package org.apache.celeborn.oracle

import java.io.{BufferedInputStream, BufferedOutputStream, ByteArrayOutputStream, File, FileInputStream, InputStream, OutputStream}
import java.net.{HttpURLConnection, InetAddress, ServerSocket, Socket, URL}
import java.nio.ByteBuffer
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
import org.apache.celeborn.common.protocol.PartitionLocation
import org.apache.celeborn.common.network.protocol.TransportMessage
import org.apache.celeborn.common.protocol.{CompressionCodec, MessageType, PbBufferStreamEnd, PbOpenStream, PbPushDataHandShake, PbReadAddCredit, PbRegionFinish, PbRegionStart, PbStreamHandler, StreamType}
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

final class FrameSocket(host: String, port: Int) {
  private val socket = new Socket(host, port)
  socket.setSoTimeout(30000)
  private val input = new BufferedInputStream(socket.getInputStream)
  private val output = new BufferedOutputStream(socket.getOutputStream)

  def send(frame: Array[Byte]): Unit = {
    output.write(frame)
    output.flush()
  }

  def readFrame(): Array[Byte] = {
    val header = new Array[Byte](9)
    var read = 0
    while (read < 9) {
      val got = input.read(header, read, 9 - read)
      if (got < 0) throw new IllegalStateException("Credit-fetch socket closed before a frame header")
      read += got
    }
    val messageSize = ((header(0) & 0xff) << 24) | ((header(1) & 0xff) << 16) | ((header(2) & 0xff) << 8) | (header(3) & 0xff)
    val bodySize = ((header(5) & 0xff) << 24) | ((header(6) & 0xff) << 16) | ((header(7) & 0xff) << 8) | (header(8) & 0xff)
    val rest = new Array[Byte](messageSize + bodySize)
    read = 0
    while (read < rest.length) {
      val got = input.read(rest, read, rest.length - read)
      if (got < 0) throw new IllegalStateException("Credit-fetch socket closed before a complete frame")
      read += got
    }
    val frame = new Array[Byte](9 + rest.length)
    System.arraycopy(header, 0, frame, 0, 9)
    System.arraycopy(rest, 0, frame, 9, rest.length)
    frame
  }

  def close(): Unit = {
    try { socket.close() } catch { case _: Throwable => () }
  }
}

object CelebornControl {
  private val mapper = new ObjectMapper()

  private def readInt(bytes: Array[Byte], offset: Int): Int =
    ((bytes(offset) & 0xff) << 24) | ((bytes(offset + 1) & 0xff) << 16) |
      ((bytes(offset + 2) & 0xff) << 8) | (bytes(offset + 3) & 0xff)

  private def readLong(bytes: Array[Byte], offset: Int): Long =
    (readInt(bytes, offset).toLong << 32) | (readInt(bytes, offset + 4).toLong & 0xffffffffL)

  private def buildFrame(messageSize: Int, frameType: Int, rest: Array[Byte]): Array[Byte] = {
    val out = ByteBuffer.allocate(9 + rest.length)
    out.putInt(messageSize)
    out.put(frameType.toByte)
    out.putInt(rest.length - messageSize)
    out.put(rest)
    out.array()
  }

  private def rpcRequestFrame(requestId: Long, body: Array[Byte]): Array[Byte] = {
    val rest = ByteBuffer.allocate(12 + body.length)
    rest.putLong(requestId)
    rest.putInt(body.length)
    rest.put(body)
    buildFrame(12, 3, rest.array())
  }

  private def transportMessageBytes(messageType: MessageType, payload: Array[Byte]): Array[Byte] = {
    val message = new TransportMessage(messageType, payload)
    val buffer = message.toByteBuffer()
    val bytes = new Array[Byte](buffer.remaining())
    buffer.get(bytes)
    bytes
  }

  private def parseTransportMessage(body: Array[Byte]): (Int, Array[Byte]) = {
    if (body.length < 8) throw new IllegalStateException("Transport message body is too short")
    val messageType = readInt(body, 0)
    val length = readInt(body, 4)
    if (length != body.length - 8) throw new IllegalStateException("Transport message length mismatch")
    (messageType, body.slice(8, 8 + length))
  }

  private def writeString(value: String): Array[Byte] = {
    val bytes = value.getBytes(StandardCharsets.UTF_8)
    val out = ByteBuffer.allocate(4 + bytes.length)
    out.putInt(bytes.length)
    out.put(bytes)
    out.array()
  }

  private def pushDataFrame(requestId: Long, shuffleKey: String, partitionUniqueId: String, body: Array[Byte]): Array[Byte] = {
    val key = writeString(shuffleKey)
    val partition = writeString(partitionUniqueId)
    val encodedLength = 8 + 1 + key.length + partition.length
    val rest = ByteBuffer.allocate(encodedLength + body.length)
    rest.putLong(requestId)
    rest.put(0.toByte)
    rest.put(key)
    rest.put(partition)
    rest.put(body)
    buildFrame(encodedLength, 11, rest.array())
  }

  private def readRpcResponse(socket: FrameSocket, requestId: Long): Array[Byte] = {
    val frame = socket.readFrame()
    if ((frame(4) & 0xff) != 4) throw new IllegalStateException(s"Expected RPC response, got frame type ${frame(4) & 0xff}")
    val rest = frame.drop(9)
    val actualId = readLong(rest, 0)
    if (actualId != requestId) throw new IllegalStateException(s"RPC response id $actualId did not match request id $requestId")
    val length = readInt(rest, 8)
    rest.slice(12, 12 + length)
  }

  private def mapPartitionPush(
      port: Int,
      shuffleKey: String,
      partitionUniqueId: String,
      partitionId: Int,
      attemptId: Int,
      records: Seq[Array[Byte]]): Unit = {
    val socket = new FrameSocket("127.0.0.1", port)
    var requestId = 2000L
    try {
      def sendRpc(messageType: MessageType, payload: Array[Byte]): Array[Byte] = {
        socket.send(rpcRequestFrame(requestId, transportMessageBytes(messageType, payload)))
        val response = readRpcResponse(socket, requestId)
        requestId += 1
        response
      }
      val handshake = PbPushDataHandShake.newBuilder()
        .setShuffleKey(shuffleKey)
        .setPartitionUniqueId(partitionUniqueId)
        .setAttemptId(attemptId)
        .setNumPartitions(1)
        .setBufferSize(65536)
        .build()
      sendRpc(MessageType.PUSH_DATA_HAND_SHAKE, handshake.toByteArray)
      val regionStart = PbRegionStart.newBuilder()
        .setShuffleKey(shuffleKey)
        .setPartitionUniqueId(partitionUniqueId)
        .setAttemptId(attemptId)
        .setCurrentRegionIndex(0)
        .setIsBroadcast(false)
        .build()
      sendRpc(MessageType.REGION_START, regionStart.toByteArray)
      records.zipWithIndex.foreach { case (record, index) =>
        val body = ByteBuffer.allocate(16 + record.length)
        body.putInt(partitionId)
        body.putInt(attemptId)
        body.putInt(index)
        body.putInt(record.length)
        body.put(record)
        socket.send(pushDataFrame(requestId, shuffleKey, partitionUniqueId, body.array()))
        readRpcResponse(socket, requestId)
        requestId += 1
      }
      val regionFinish = PbRegionFinish.newBuilder()
        .setShuffleKey(shuffleKey)
        .setPartitionUniqueId(partitionUniqueId)
        .setAttemptId(attemptId)
        .build()
      sendRpc(MessageType.REGION_FINISH, regionFinish.toByteArray)
    } finally {
      socket.close()
    }
  }

  private def creditFetch(port: Int, shuffleKey: String, fileName: String): (Array[Byte], java.util.Map[String, Object]) = {
    val socket = new FrameSocket("127.0.0.1", port)
    try {
      var requestId = 1000L
      val openStream = PbOpenStream.newBuilder()
        .setShuffleKey(shuffleKey)
        .setFileName(fileName)
        .setStartIndex(0)
        .setEndIndex(0)
        .setInitialCredit(1024)
        .setReadLocalShuffle(false)
        .build()
      socket.send(rpcRequestFrame(requestId, transportMessageBytes(MessageType.OPEN_STREAM, openStream.toByteArray)))
      val data = new ByteArrayOutputStream()
      var dataFrames = 0
      var responseFrames = 0
      var done = false
      var streamId = -1L
      while (!done) {
        val frame = socket.readFrame()
        val frameType = frame(4) & 0xff
        if (frameType == 4) {
          val rest = frame.drop(9)
          val length = readInt(rest, 8)
          val body = rest.slice(12, 12 + length)
          if (body.nonEmpty) {
            val (messageType, payload) = parseTransportMessage(body)
            if (messageType == MessageType.STREAM_HANDLER.getNumber) {
              streamId = PbStreamHandler.parseFrom(payload).getStreamId
            }
          }
          responseFrames += 1
        } else if (frameType == 17) {
          val rest = frame.drop(9)
          val sid = readLong(rest, 0)
          data.write(rest, 8, rest.length - 8)
          dataFrames += 1
          if (streamId == -1L) streamId = sid
        } else if (frameType == 3) {
          val rest = frame.drop(9)
          val length = readInt(rest, 8)
          val body = rest.slice(12, 12 + length)
          val (messageType, _) = parseTransportMessage(body)
          if (messageType == MessageType.BUFFER_STREAM_END.getNumber) done = true
          else throw new IllegalStateException(s"Unexpected credit-fetch RPC message type $messageType")
        } else if (frameType == 19) {
          val rest = frame.drop(9)
          val sid = readLong(rest, 0)
          val backlog = readInt(rest, 8)
          if (backlog > 0) {
            requestId += 1
            val credit = PbReadAddCredit.newBuilder().setStreamId(sid).setCredit(backlog).build()
            socket.send(rpcRequestFrame(requestId, transportMessageBytes(MessageType.READ_ADD_CREDIT, credit.toByteArray)))
          }
        } else {
          throw new IllegalStateException(s"Unexpected credit-fetch frame type $frameType")
        }
      }
      requestId += 1
      val end = PbBufferStreamEnd.newBuilder().setStreamType(StreamType.CreditStream).setStreamId(streamId).build()
      socket.send(rpcRequestFrame(requestId, transportMessageBytes(MessageType.BUFFER_STREAM_END, end.toByteArray)))
      val stats = new java.util.LinkedHashMap[String, Object]()
      stats.put("streamId", java.lang.Long.valueOf(streamId))
      stats.put("readDataFrames", java.lang.Integer.valueOf(dataFrames))
      stats.put("responseFrames", java.lang.Integer.valueOf(responseFrames))
      stats.put("bytes", java.lang.Integer.valueOf(data.size()))
      (data.toByteArray, stats)
    } finally {
      socket.close()
    }
  }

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

  private def exportStorage(source: File, destination: File, root: Path): Unit = {
    val entries = source.listFiles()
    if (entries != null) {
      entries.foreach { entry =>
        val relative = root.relativize(entry.toPath)
        val target = new File(destination, relative.toString)
        if (entry.isDirectory) {
          target.mkdirs()
          exportStorage(entry, destination, root)
        } else if (entry.isFile) {
          target.getParentFile.mkdirs()
          Files.copy(entry.toPath, target.toPath, java.nio.file.StandardCopyOption.REPLACE_EXISTING)
        }
      }
    }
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

  private def httpExchange(port: Int, method: String, path: String): (Int, String, String) = {
    val connection = new URL(s"http://127.0.0.1:$port$path").openConnection().asInstanceOf[HttpURLConnection]
    try {
      connection.setRequestMethod(method)
      connection.setConnectTimeout(10000)
      connection.setReadTimeout(30000)
      connection.setInstanceFollowRedirects(false)
      val status = connection.getResponseCode
      val stream =
        if (status >= 400) connection.getErrorStream else connection.getInputStream
      val body =
        if (stream == null) ""
        else {
          val bytes = new ByteArrayOutputStream()
          val buffer = new Array[Byte](8192)
          var read = stream.read(buffer)
          while (read >= 0) {
            bytes.write(buffer, 0, read)
            read = stream.read(buffer)
          }
          stream.close()
          new String(bytes.toByteArray, StandardCharsets.UTF_8)
        }
      (status, Option(connection.getContentType).getOrElse(""), body)
    } finally {
      connection.disconnect()
    }
  }

  private def restEvidence(
      port: Int,
      id: String,
      method: String,
      path: String): java.util.Map[String, Object] = {
    val (status, contentType, body) = httpExchange(port, method, path)
    val item = new java.util.LinkedHashMap[String, Object]()
    item.put("id", id)
    item.put("method", method)
    item.put("path", path)
    item.put("status", java.lang.Integer.valueOf(status))
    item.put("contentType", contentType)
    item.put("body", body)
    item
  }

  def main(args: Array[String]): Unit = {
    try {
      runMain(args)
    } catch {
      case error: Throwable =>
        error.printStackTrace()
        System.exit(1)
    }
    System.exit(0)
  }

  private def runMain(args: Array[String]): Unit = {
    val outDir = new File(args(0))
    val storageDir = new File(args(1))
    outDir.mkdirs()
    storageDir.mkdirs()
    val masterPort = args(2).toInt
    val scenario = if (args.length > 3) args(3) else "reduce-none"
    val isMapPartition = scenario == "map-credit-fetch"
    val isSort = scenario == "reduce-sort-fetch"
    val isMemoryHdd = scenario == "reduce-memory-hdd"
    val codec = scenario match {
      case "reduce-lz4" => CompressionCodec.LZ4
      case "reduce-zstd" => CompressionCodec.ZSTD
      case _ => CompressionCodec.NONE
    }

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
    if (isMemoryHdd) {
      val memorySettings = Seq(
        "celeborn.storage.availableTypes" -> "MEMORY,HDD",
        "celeborn.worker.memoryFileStorage.maxFileSize" -> "16k",
        "celeborn.worker.directMemoryRatioForMemoryFileStorage" -> "0.1",
        "celeborn.worker.directMemoryRatioToPauseReceive" -> "0.8",
        "celeborn.worker.directMemoryRatioToPauseReplicate" -> "0.9",
        "celeborn.worker.directMemoryRatioToResume" -> "0.5",
        "celeborn.worker.partitionSorter.directMemoryRatioThreshold" -> "0.6",
        "celeborn.worker.directMemoryRatioForReadBuffer" -> "0.1",
        "celeborn.worker.directMemoryCheckInterval" -> "10",
        "celeborn.worker.directMemoryReportIntervalSecond" -> "10",
        "celeborn.worker.readBuffer.allocationWait" -> "10ms",
        "celeborn.worker.storage.createFilePolicy" -> "MEMORY,HDD",
        "celeborn.worker.storage.evictFilePolicy" -> "MEMORY,HDD")
      memorySettings.foreach { case (key, value) =>
        masterConf.put(key, value)
        workerConf.put(key, value)
      }
    }
    val enablesMetrics = isMemoryHdd || scenario == "rest-metrics"
    if (enablesMetrics) {
      masterConf.put("celeborn.metrics.enabled", "true")
      workerConf.put("celeborn.metrics.enabled", "true")
      val prometheusSink =
        "celeborn.metrics.conf.*.sink.prometheusServlet.class" ->
          "org.apache.celeborn.common.metrics.sink.PrometheusServlet"
      masterConf.put(prometheusSink._1, prometheusSink._2)
      workerConf.put(prometheusSink._1, prometheusSink._2)
    }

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
      val attemptId = 0
      val partitionId = 0
      val numMappers = if (isSort) 2 else 1
      val numPartitions = 1

      val clientConf = new CelebornConf()
        .set(CelebornConf.MASTER_ENDPOINTS.key, s"127.0.0.1:$masterPort")
        .set(CelebornConf.SHUFFLE_COMPRESSION_CODEC.key, codec.name)
        .set(CelebornConf.CLIENT_PUSH_REPLICATE_ENABLED.key, "false")
        .set(CelebornConf.CLIENT_PUSH_BUFFER_MAX_SIZE.key, "256K")
        .set(CelebornConf.CLIENT_SHUFFLE_INTEGRITY_CHECK_ENABLED.key, "false")
        .set("celeborn.data.io.numConnectionsPerPeer", "1")
        .set("celeborn.push.io.threads", "1")
        .set("celeborn.fetch.io.threads", "1")
      if (isMapPartition) {
        clientConf.set("celeborn.client.shuffle.partition.type", "MAP")
      }
      if (isMemoryHdd) {
        clientConf.set(CelebornConf.ACTIVE_STORAGE_TYPES.key, "MEMORY,HDD")
      }

      val record1 = fixedRecord("A", 1024)
      val record2 = fixedRecord("B", 32768)
      val record3 = fixedRecord("A", 1024)
      val record4 = fixedRecord("C", 16384)
      val record5 = fixedRecord("D", 2048)
      val records = if (isSort) Seq(record4, record5, record1, record2) else Seq(record1, record2, record3, record4)

      val lifecycleManager = new LifecycleManager(appId, clientConf)
      val shuffleClient = new ShuffleClientImpl(appId, clientConf, UserIdentifier("aamf", "oracle"))
      shuffleClient.setupLifecycleManagerRef(lifecycleManager.self)
      var output: Array[Byte] = Array.emptyByteArray
      val pushResults = new mutable.ArrayBuffer[java.util.Map[String, Object]]()
      val statuses = new java.util.LinkedHashMap[String, Object]()
      var creditStats: java.util.Map[String, Object] = null
      try {
        val metricsCallback = new MetricsCallback {
          override def incBytesRead(bytesWritten: Long): Unit = {}
          override def incReadTime(time: Long): Unit = {}
        }
        if (isMapPartition) {
          val location = shuffleClient.registerMapPartitionTask(shuffleId, numMappers, 0, attemptId, partitionId)
          val field = classOf[ShuffleClientImpl].getDeclaredField("reducePartitionMap")
          field.setAccessible(true)
          val outer = field.get(shuffleClient).asInstanceOf[java.util.Map[Integer, java.util.concurrent.ConcurrentHashMap[Integer, PartitionLocation]]]
          val locations = new java.util.concurrent.ConcurrentHashMap[Integer, PartitionLocation]()
          locations.put(Integer.valueOf(partitionId), location)
          outer.put(Integer.valueOf(shuffleId), locations)
          mapPartitionPush(pushProxy.port, s"$appId-$shuffleId", location.getUniqueId, partitionId, attemptId, records)
          records.zipWithIndex.foreach { case (record, index) =>
            pushResults += resultEntry("pushData", index, record.length)
          }
          shuffleClient.mapPartitionMapperEnd(shuffleId, 0, attemptId, numMappers, numPartitions, partitionId)
          statuses.put("pushData", "SUCCESS")
          statuses.put("registerMapPartitionTask", "SUCCESS")
          statuses.put("mapPartitionMapperEnd", "SUCCESS")
          val fetched = creditFetch(fetchProxy.port, s"$appId-$shuffleId", location.getFileName)
          output = fetched._1
          creditStats = fetched._2
          statuses.put("creditFetch", "SUCCESS")
        } else if (isSort) {
          val map1Records = Seq(record4, record5)
          map1Records.zipWithIndex.foreach { case (record, index) =>
            val value = shuffleClient.pushData(shuffleId, 1, attemptId, partitionId, record, 0, record.length, numMappers, numPartitions)
            pushResults += resultEntry("pushData", index, value)
          }
          shuffleClient.mapperEnd(shuffleId, 1, attemptId, numMappers, numPartitions)
          val map0Records = Seq(record1, record2)
          map0Records.zipWithIndex.foreach { case (record, index) =>
            val value = shuffleClient.pushData(shuffleId, 0, attemptId, partitionId, record, 0, record.length, numMappers, numPartitions)
            pushResults += resultEntry("pushData", index + map1Records.length, value)
          }
          shuffleClient.mapperEnd(shuffleId, 0, attemptId, numMappers, numPartitions)
          statuses.put("pushData", "SUCCESS")
          statuses.put("mapperEnd", "SUCCESS")
          val inputStream = shuffleClient.readPartition(
            shuffleId, shuffleId, partitionId, 0, 0, 0, 2,
            null, null, null, null, null, null, metricsCallback, true)
          val buffer = new ByteArrayOutputStream()
          val chunk = new Array[Byte](8192)
          var read = inputStream.read(chunk)
          while (read >= 0) {
            buffer.write(chunk, 0, read)
            read = inputStream.read(chunk)
          }
          inputStream.close()
          output = buffer.toByteArray
          statuses.put("readPartition", "SUCCESS")
        } else {
          val r1 = shuffleClient.pushData(shuffleId, 0, attemptId, partitionId, record1, 0, record1.length, numMappers, numPartitions)
          pushResults += resultEntry("pushData", 0, r1)
          val r2 = shuffleClient.pushData(shuffleId, 0, attemptId, partitionId, record2, 0, record2.length, numMappers, numPartitions)
          pushResults += resultEntry("pushData", 1, r2)
          shuffleClient.mergeData(shuffleId, 0, attemptId, partitionId, record3, 0, record3.length, numMappers, numPartitions)
          shuffleClient.mergeData(shuffleId, 0, attemptId, partitionId, record4, 0, record4.length, numMappers, numPartitions)
          shuffleClient.pushMergedData(shuffleId, 0, attemptId)
          shuffleClient.mapperEnd(shuffleId, 0, attemptId, numMappers, numPartitions)
          statuses.put("pushData", "SUCCESS")
          statuses.put("mergeData", "SUCCESS")
          statuses.put("pushMergedData", "SUCCESS")
          statuses.put("mapperEnd", "SUCCESS")
          val inputStream = shuffleClient.readPartition(
            shuffleId, shuffleId, partitionId, 0, 0, 0, Integer.MAX_VALUE,
            null, null, null, null, null, null, metricsCallback, true)
          val buffer = new ByteArrayOutputStream()
          val chunk = new Array[Byte](8192)
          var read = inputStream.read(chunk)
          while (read >= 0) {
            buffer.write(chunk, 0, read)
            read = inputStream.read(chunk)
          }
          inputStream.close()
          output = buffer.toByteArray
          statuses.put("readPartition", "SUCCESS")
        }
      } finally {
        try { shuffleClient.shutdown() } catch { case _: Throwable => () }
        try { lifecycleManager.rpcEnv.shutdown() } catch { case _: Throwable => () }
      }
      Thread.sleep(1000L)

      val restPort = worker.conf.workerHttpPort
      val rest = new java.util.ArrayList[java.util.Map[String, Object]]()
      rest.add(restEvidence(restPort, "ping", "GET", "/ping"))
      rest.add(restEvidence(restPort, "is-registered", "GET", "/isRegistered"))
      rest.add(restEvidence(restPort, "shuffle", "GET", "/shuffle"))
      rest.add(restEvidence(restPort, "applications", "GET", "/applications"))
      rest.add(restEvidence(restPort, "partition-locations", "GET", "/listPartitionLocationInfo"))
      val metricsResponse = restEvidence(restPort, "prometheus", "GET", "/metrics/prometheus")

      val storage = snapshotStorage(storageDir, storageDir.toPath)
      exportStorage(storageDir, new File(outDir, "storage"), storageDir.toPath)
      statuses.put("fetchedLength", java.lang.Integer.valueOf(output.length))
      val root = new java.util.LinkedHashMap[String, Object]()
      root.put("sourceCommit", "90d79ff96ed26d3ce9ccac0b0d4f653601d73c23")
      root.put("celebornVersion", "0.7.0")
      root.put("javaVersion", System.getProperty("java.version"))
      root.put("javaVendor", System.getProperty("java.vendor"))
      root.put("osName", System.getProperty("os.name"))
      root.put("osArch", System.getProperty("os.arch"))
      root.put("scenario", scenario)
      root.put("compressionCodec", codec.name)
      root.put("partitionType", if (isMapPartition) "MAP" else "REDUCE")
      root.put("appId", appId)
      root.put("shuffleId", java.lang.Integer.valueOf(shuffleId))
      root.put("mapId", java.lang.Integer.valueOf(0))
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
      properties.put("client:celeborn.shuffle.compression.codec", codec.name)
      properties.put("client:celeborn.client.push.replicate.enabled", "false")
      properties.put("client:celeborn.client.push.buffer.max.size", "256K")
      properties.put("client:celeborn.client.shuffle.integrity.check.enabled", "false")
      properties.put("client:celeborn.data.io.numConnectionsPerPeer", "1")
      properties.put("client:celeborn.push.io.threads", "1")
      properties.put("client:celeborn.fetch.io.threads", "1")
      if (isMapPartition) properties.put("client:celeborn.client.shuffle.partition.type", "MAP")
      if (isMemoryHdd) properties.put("client:celeborn.storage.availableTypes", "MEMORY,HDD")
      root.put("properties", properties)
      root.put("rest", rest)
      root.put("prometheus", metricsResponse.get("body"))
      root.put("prometheusStatus", metricsResponse.get("status"))
      root.put("prometheusContentType", metricsResponse.get("contentType"))
      root.put("statuses", statuses)
      root.put("evictedFileCount", java.lang.Long.valueOf(worker.storageManager.evictedFileCount.get()))
      root.put("evictedLocalFileCount", java.lang.Long.valueOf(worker.storageManager.evictedLocalFileCount.get()))
      root.put("inputRecords", records.map { bytes =>
        val item = new java.util.LinkedHashMap[String, Object]()
        item.put("sha256", sha256(bytes))
        item.put("length", java.lang.Integer.valueOf(bytes.length))
        item.put("base64", Base64.getEncoder.encodeToString(bytes))
        item
      }.asJava)
      root.put("pushResults", pushResults.asJava)
      if (creditStats != null) root.put("creditFetch", creditStats)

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
