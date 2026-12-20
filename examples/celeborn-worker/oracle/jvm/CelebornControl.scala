package org.apache.celeborn.oracle

import java.io.{BufferedInputStream, ByteArrayOutputStream, File, FileInputStream, InputStream, OutputStream}
import java.net.{InetAddress, ServerSocket, Socket}
import java.nio.charset.StandardCharsets
import java.nio.file.{Files, Path, Paths}
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.atomic.AtomicLong

import scala.collection.JavaConverters._
import scala.collection.mutable

import com.fasterxml.jackson.databind.ObjectMapper

import org.apache.celeborn.client.{LifecycleManager, ShuffleClientImpl}
import org.apache.celeborn.client.read.MetricsCallback
import org.apache.celeborn.common.CelebornConf
import org.apache.celeborn.common.identity.UserIdentifier
import org.apache.celeborn.common.meta.WorkerInfo
import org.apache.celeborn.common.protocol.CompressionCodec
import org.apache.celeborn.common.rpc.RpcAddress
import org.apache.celeborn.common.util.Utils
import org.apache.celeborn.service.deploy.MiniClusterFeature

final case class CapturedFrame(endpoint: String, connection: String, direction: String, frameType: Int, bytes: Array[Byte])

final class CaptureLog {
  private val sequence = new AtomicLong(0)
  private val events = new mutable.ArrayBuffer[(Long, CapturedFrame)]()
  private val connectionCounts = new mutable.HashMap[String, Int]()

  def nextConnection(endpoint: String): String = synchronized {
    val n = connectionCounts.getOrElse(endpoint, 0)
    connectionCounts.put(endpoint, n + 1)
    s"$endpoint-${n + 1}"
  }

  def record(frame: CapturedFrame): Unit = synchronized {
    events += ((sequence.getAndIncrement(), frame))
  }

  def ordered: Seq[CapturedFrame] = synchronized { events.sortBy(_._1).map(_._2) }

  def endpoints: Seq[String] = synchronized { connectionCounts.keys.toSeq.sorted }
}

final class TcpProxy(val endpoint: String, targetPort: Int, capture: CaptureLog) {
  private val server = new ServerSocket(0, 64, InetAddress.getByName("127.0.0.1"))
  val port: Int = server.getLocalPort
  private var running = true

  private val acceptThread = new Thread(new Runnable {
    override def run(): Unit = {
      while (running) {
        try {
          val down = server.accept()
          val up = new Socket("127.0.0.1", targetPort)
          down.setTcpNoDelay(true)
          up.setTcpNoDelay(true)
          val connection = capture.nextConnection(endpoint)
          val a = new Thread(new Runnable {
            override def run(): Unit = pump(connection, down, up, "c2s", endpoint)
          }, s"$endpoint-c2s-$connection")
          val b = new Thread(new Runnable {
            override def run(): Unit = pump(connection, up, down, "s2c", endpoint)
          }, s"$endpoint-s2c-$connection")
          a.setDaemon(true)
          b.setDaemon(true)
          a.start()
          b.start()
        } catch {
          case _: Throwable if !running => ()
          case error: Throwable => throw error
        }
      }
    }
  }, s"$endpoint-accept")
  acceptThread.setDaemon(true)
  acceptThread.start()

  private def readFully(in: InputStream, length: Int): Array[Byte] = {
    val bytes = new Array[Byte](length)
    var read = 0
    while (read < length) {
      val got = in.read(bytes, read, length - read)
      if (got < 0) return null
      read += got
    }
    bytes
  }

  private def pump(connection: String, from: Socket, to: Socket, direction: String, endpoint: String): Unit = {
    try {
      val in = new BufferedInputStream(from.getInputStream)
      val out = to.getOutputStream
      var active = true
      while (active) {
        val header = readFully(in, 9)
        if (header == null) {
          active = false
        } else {
          val messageSize = ((header(0) & 0xff) << 24) | ((header(1) & 0xff) << 16) | ((header(2) & 0xff) << 8) | (header(3) & 0xff)
          val frameType = header(4) & 0xff
          val bodySize = ((header(5) & 0xff) << 24) | ((header(6) & 0xff) << 16) | ((header(7) & 0xff) << 8) | (header(8) & 0xff)
          val restLength = messageSize + bodySize
          if (restLength < 0) throw new IllegalStateException(s"Negative frame body from $endpoint: $restLength")
          val rest = readFully(in, restLength)
          if (rest == null) {
            active = false
          } else {
            val frame = new Array[Byte](9 + restLength)
            System.arraycopy(header, 0, frame, 0, 9)
            System.arraycopy(rest, 0, frame, 9, restLength)
            capture.record(CapturedFrame(endpoint, connection, direction, frameType, frame))
            out.write(frame)
            out.flush()
          }
        }
      }
    } catch {
      case _: Throwable => ()
    } finally {
      try { from.close() } catch { case _: Throwable => () }
      try { to.close() } catch { case _: Throwable => () }
    }
  }

  def close(): Unit = {
    running = false
    try { server.close() } catch { case _: Throwable => () }
  }
}

object CelebornControl {
  private val mapper = new ObjectMapper()

  private def sha256(bytes: Array[Byte]): String = {
    val digest = MessageDigest.getInstance("SHA-256")
    digest.update(bytes)
    digest.digest().map(b => f"${b & 0xff}%02x").mkString
  }

  private def sha256File(file: File): String = {
    val digest = MessageDigest.getInstance("SHA-256")
    val in = new BufferedInputStream(new FileInputStream(file))
    try {
      val buffer = new Array[Byte](65536)
      var read = in.read(buffer)
      while (read >= 0) {
        digest.update(buffer, 0, read)
        read = in.read(buffer)
      }
    } finally in.close()
    digest.digest().map(b => f"${b & 0xff}%02x").mkString
  }

  private def fixedRecord(tag: String, length: Int): Array[Byte] = {
    val seed = s"celeborn-oracle-v1:$tag:".getBytes(StandardCharsets.UTF_8)
    val out = new ByteArrayOutputStream(length)
    out.write(seed)
    var counter = 0
    while (out.size() < length) {
      val block = MessageDigest.getInstance("SHA-256").digest(s"${tag}:${counter}".getBytes(StandardCharsets.UTF_8))
      val toWrite = math.min(block.length, length - out.size())
      out.write(block, 0, toWrite)
      counter += 1
    }
    out.toByteArray
  }

  private def snapshotStorage(root: File, base: Path): Seq[java.util.Map[String, Object]] = {
    val result = new mutable.ArrayBuffer[java.util.Map[String, Object]]()
    def visit(dir: File): Unit = {
      val entries = dir.listFiles()
      if (entries != null) {
        entries.sortBy(_.getName).foreach { entry =>
          if (entry.isDirectory) visit(entry)
          else {
            val rel = base.relativize(entry.toPath).toString.replace(File.separatorChar, '/')
            val item = new java.util.LinkedHashMap[String, Object]()
            item.put("path", rel)
            item.put("size", java.lang.Long.valueOf(entry.length()))
            item.put("sha256", sha256File(entry))
            result += item
          }
        }
      }
    }
    if (root.exists()) visit(root)
    result.toSeq
  }

  def main(args: Array[String]): Unit = {
    val outDir = new File(args(0))
    val storageDir = new File(args(1))
    outDir.mkdirs()
    storageDir.mkdirs()
    val masterPort = args(2).toInt

    val captureLog = new CaptureLog()
    val masterConf = new mutable.LinkedHashMap[String, String]()
    masterConf.put("celeborn.master.host", "127.0.0.1")
    masterConf.put("celeborn.master.port", masterPort.toString)
    masterConf.put("celeborn.master.endpoints", s"127.0.0.1:$masterPort")
    masterConf.put("celeborn.metrics.enabled", "false")
    masterConf.put("celeborn.worker.heartbeat.timeout", "3600000")

    val masterProxy = new TcpProxy("master", masterPort, captureLog)

    val workerConf = new mutable.LinkedHashMap[String, String]()
    workerConf.put("celeborn.master.endpoints", s"127.0.0.1:${masterProxy.port}")
    workerConf.put("celeborn.master.internal.endpoints", s"127.0.0.1:${masterProxy.port}")
    workerConf.put("celeborn.worker.storage.dirs", storageDir.getAbsolutePath)
    workerConf.put("celeborn.worker.disk.monitor.enabled", "false")
    workerConf.put("celeborn.metrics.enabled", "false")
    workerConf.put("celeborn.port.maxRetry", "0")
    workerConf.put("celeborn.worker.register.timeout", "180s")
    workerConf.put("celeborn.worker.heartbeat.timeout", "3600000")
    workerConf.put("celeborn.client.push.replicate.enabled", "false")

    val cluster = new MiniClusterFeature {}
    val (master, workers) = cluster.setupMiniClusterWithRandomPorts(masterConf.toMap, workerConf.toMap, 1)
    val worker = workers.head
    try {
      val original = master.statusSystem.workersMap.values().asScala.head
      val pushProxy = new TcpProxy("worker-push", original.pushPort, captureLog)
      val fetchProxy = new TcpProxy("worker-fetch", original.fetchPort, captureLog)
      val rpcProxy = new TcpProxy("worker-rpc", original.rpcPort, captureLog)
      val replicateProxy = new TcpProxy("worker-replicate", original.replicatePort, captureLog)

      val replaced = new WorkerInfo(
        original.host,
        rpcProxy.port,
        pushProxy.port,
        fetchProxy.port,
        replicateProxy.port,
        original.internalPort,
        original.diskInfos,
        original.userResourceConsumption)
      replaced.networkLocation = original.networkLocation
      val map = master.statusSystem.workersMap
      map.synchronized {
        map.remove(original.toUniqueId)
        map.put(replaced.toUniqueId, replaced)
      }
      val available = master.statusSystem.availableWorkers
      available.remove(original)
      available.add(replaced)

      val appId = "aamf-celeborn-oracle"
      val shuffleId = 1
      val mapId = 0
      val attemptId = 0
      val partitionId = 0
      val numMappers = 1
      val numPartitions = 1

      val clientConf = new CelebornConf()
        .set(CelebornConf.MASTER_ENDPOINTS.key, s"127.0.0.1:$masterPort")
        .set(CelebornConf.SHUFFLE_COMPRESSION_CODEC.key, CompressionCodec.NONE.name)
        .set(CelebornConf.CLIENT_PUSH_REPLICATE_ENABLED.key, "false")
        .set(CelebornConf.CLIENT_PUSH_BUFFER_MAX_SIZE.key, "256K")
        .set(CelebornConf.CLIENT_SHUFFLE_INTEGRITY_CHECK_ENABLED.key, "false")
        .set("celeborn.data.io.numConnectionsPerPeer", "1")
        .set("celeborn.push.io.threads", "1")
        .set("celeborn.fetch.io.threads", "1")

      val record1 = fixedRecord("A", 1024)
      val record2 = fixedRecord("B", 32768)
      val record3 = fixedRecord("A", 1024)
      val record4 = fixedRecord("C", 16384)
      val records = Seq(record1, record2, record3, record4)

      val lifecycleManager = new LifecycleManager(appId, clientConf)
      val shuffleClient = new ShuffleClientImpl(appId, clientConf, UserIdentifier("aamf", "oracle"))
      shuffleClient.setupLifecycleManagerRef(lifecycleManager.self)
      var output: Array[Byte] = Array.emptyByteArray
      val pushResults = new mutable.ArrayBuffer[java.util.Map[String, Object]]()
      try {
        val r1 = shuffleClient.pushData(shuffleId, mapId, attemptId, partitionId, record1, 0, record1.length, numMappers, numPartitions)
        pushResults += resultEntry("pushData", 0, r1)
        val r2 = shuffleClient.pushData(shuffleId, mapId, attemptId, partitionId, record2, 0, record2.length, numMappers, numPartitions)
        pushResults += resultEntry("pushData", 1, r2)
        shuffleClient.mergeData(shuffleId, mapId, attemptId, partitionId, record3, 0, record3.length, numMappers, numPartitions)
        shuffleClient.mergeData(shuffleId, mapId, attemptId, partitionId, record4, 0, record4.length, numMappers, numPartitions)
        shuffleClient.pushMergedData(shuffleId, mapId, attemptId)
        shuffleClient.mapperEnd(shuffleId, mapId, attemptId, numMappers, numPartitions)

        val metricsCallback = new MetricsCallback {
          override def incBytesRead(bytesWritten: Long): Unit = {}
          override def incReadTime(time: Long): Unit = {}
        }
        val inputStream = shuffleClient.readPartition(
          shuffleId,
          shuffleId,
          partitionId,
          0,
          0,
          0,
          Integer.MAX_VALUE,
          null,
          null,
          null,
          null,
          null,
          null,
          metricsCallback,
          true)
        val buffer = new ByteArrayOutputStream()
        val chunk = new Array[Byte](8192)
        var read = inputStream.read(chunk)
        while (read >= 0) {
          buffer.write(chunk, 0, read)
          read = inputStream.read(chunk)
        }
        inputStream.close()
        output = buffer.toByteArray
      } finally {
        try { shuffleClient.shutdown() } catch { case _: Throwable => () }
        try { lifecycleManager.rpcEnv.shutdown() } catch { case _: Throwable => () }
      }
      Thread.sleep(1000L)

      val storage = snapshotStorage(storageDir, storageDir.toPath)
      val statuses = new java.util.LinkedHashMap[String, Object]()
      statuses.put("pushData", "SUCCESS")
      statuses.put("mergeData", "SUCCESS")
      statuses.put("pushMergedData", "SUCCESS")
      statuses.put("mapperEnd", "SUCCESS")
      statuses.put("readPartition", "SUCCESS")
      statuses.put("fetchedLength", java.lang.Integer.valueOf(output.length))
      val root = new java.util.LinkedHashMap[String, Object]()
      root.put("sourceCommit", "90d79ff96ed26d3ce9ccac0b0d4f653601d73c23")
      root.put("celebornVersion", "0.7.0")
      root.put("javaVersion", System.getProperty("java.version"))
      root.put("javaVendor", System.getProperty("java.vendor"))
      root.put("osName", System.getProperty("os.name"))
      root.put("osArch", System.getProperty("os.arch"))
      root.put("compressionCodec", "NONE")
      root.put("appId", appId)
      root.put("shuffleId", java.lang.Integer.valueOf(shuffleId))
      root.put("mapId", java.lang.Integer.valueOf(mapId))
      root.put("attemptId", java.lang.Integer.valueOf(attemptId))
      root.put("partitionId", java.lang.Integer.valueOf(partitionId))
      root.put("numMappers", java.lang.Integer.valueOf(numMappers))
      root.put("numPartitions", java.lang.Integer.valueOf(numPartitions))
      root.put("workerStorage", storageDir.getAbsolutePath)
      val ports = new java.util.LinkedHashMap[String, Object]()
      ports.put("master", java.lang.Integer.valueOf(masterPort))
      ports.put("master-proxy", java.lang.Integer.valueOf(masterProxy.port))
      ports.put("worker-rpc", java.lang.Integer.valueOf(rpcProxy.port))
      ports.put("worker-push", java.lang.Integer.valueOf(pushProxy.port))
      ports.put("worker-fetch", java.lang.Integer.valueOf(fetchProxy.port))
      ports.put("worker-replicate", java.lang.Integer.valueOf(replicateProxy.port))
      ports.put("worker-rpc-actual", java.lang.Integer.valueOf(original.rpcPort))
      ports.put("worker-push-actual", java.lang.Integer.valueOf(original.pushPort))
      ports.put("worker-fetch-actual", java.lang.Integer.valueOf(original.fetchPort))
      ports.put("worker-replicate-actual", java.lang.Integer.valueOf(original.replicatePort))
      ports.put("worker-http-actual", java.lang.Integer.valueOf(worker.conf.workerHttpPort))
      root.put("ports", ports)
      root.put("workerHost", original.host)
      val properties = new java.util.LinkedHashMap[String, Object]()
      masterConf.foreach { case (key, value) => properties.put(s"master:$key", value) }
      workerConf.foreach { case (key, value) => properties.put(s"worker:$key", value) }
      properties.put("client:celeborn.master.endpoints", s"127.0.0.1:$masterPort")
      properties.put("client:celeborn.shuffle.compression.codec", "NONE")
      properties.put("client:celeborn.client.push.replicate.enabled", "false")
      properties.put("client:celeborn.client.push.buffer.max.size", "256K")
      properties.put("client:celeborn.client.shuffle.integrity.check.enabled", "false")
      properties.put("client:celeborn.data.io.numConnectionsPerPeer", "1")
      properties.put("client:celeborn.push.io.threads", "1")
      properties.put("client:celeborn.fetch.io.threads", "1")
      root.put("properties", properties)
      root.put("statuses", statuses)
      root.put("inputRecords", records.map { bytes =>
        val item = new java.util.LinkedHashMap[String, Object]()
        item.put("sha256", sha256(bytes))
        item.put("length", java.lang.Integer.valueOf(bytes.length))
        item.put("base64", Base64.getEncoder.encodeToString(bytes))
        item
      }.asJava)
      root.put("pushResults", pushResults.asJava)

      val outFile = new File(outDir, "output.bin")
      Files.write(outFile.toPath, output)
      root.put("outputSha256", sha256(output))
      root.put("outputLength", java.lang.Integer.valueOf(output.length))
      val transcript = new java.util.ArrayList[java.util.Map[String, Object]]()
      captureLog.ordered.foreach { frame =>
        val item = new java.util.LinkedHashMap[String, Object]()
        item.put("endpoint", frame.endpoint)
        item.put("connection", frame.connection)
        item.put("direction", frame.direction)
        item.put("type", java.lang.Integer.valueOf(frame.frameType))
        item.put("bytes", Base64.getEncoder.encodeToString(frame.bytes))
        transcript.add(item)
      }
      root.put("transcript", transcript)
      root.put("storage", storage.asJava)
      mapper.writeValue(new File(outDir, "evidence.json"), root)
    } finally {
      try { cluster.shutdownMiniCluster() } catch { case _: Throwable => () }
    }
  }

  private def resultEntry(operation: String, index: Int, value: Int): java.util.Map[String, Object] = {
    val entry = new java.util.LinkedHashMap[String, Object]()
    entry.put("operation", operation)
    entry.put("index", java.lang.Integer.valueOf(index))
    entry.put("value", java.lang.Integer.valueOf(value))
    entry
  }
}
