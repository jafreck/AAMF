import io.netty.buffer.ByteBuf;
import io.netty.buffer.Unpooled;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.FileInputStream;
import java.io.InputStreamReader;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Properties;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.apache.celeborn.client.LifecycleManager;
import org.apache.celeborn.client.ShuffleClient;
import org.apache.celeborn.client.read.CelebornInputStream;
import org.apache.celeborn.client.read.MetricsCallback;
import org.apache.celeborn.common.CelebornConf;
import org.apache.celeborn.common.identity.UserIdentifier;
import org.apache.celeborn.common.network.buffer.NettyManagedBuffer;
import org.apache.celeborn.common.network.client.RpcResponseCallback;
import org.apache.celeborn.common.network.client.TransportClient;
import org.apache.celeborn.common.network.protocol.PushData;
import org.apache.celeborn.common.network.protocol.TransportMessage;
import org.apache.celeborn.common.protocol.MessageType;
import org.apache.celeborn.common.protocol.PartitionLocation;
import org.apache.celeborn.common.protocol.PbPartitionLocation;
import org.apache.celeborn.common.protocol.PbPushDataHandShake;
import org.apache.celeborn.common.protocol.PbRegionFinish;
import org.apache.celeborn.common.protocol.PbRegionStart;

public class ShuffleClientBridge {
  private static final String PREFIX = "@RES:";

  private static final MetricsCallback NOOP_METRICS = new MetricsCallback() {
    @Override
    public void incBytesRead(long bytesRead) {}

    @Override
    public void incReadTime(long time) {}
  };

  private static byte[] readFully(CelebornInputStream stream) throws Exception {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    byte[] buf = new byte[8192];
    int n;
    while ((n = stream.read(buf)) >= 0) {
      if (n > 0) out.write(buf, 0, n);
    }
    stream.close();
    return out.toByteArray();
  }

  private static void reply(String line) {
    System.out.println(PREFIX + line);
    System.out.flush();
  }

  private static String sanitizeError(Throwable error) {
    StringBuilder sb = new StringBuilder();
    Throwable cur = error;
    while (cur != null) {
      if (sb.length() > 0) sb.append(" <- ");
      sb.append(cur.getClass().getSimpleName());
      if (cur.getMessage() != null && !cur.getMessage().isEmpty()) {
        sb.append(": ").append(cur.getMessage().replace('\n', ' ').replace('\r', ' '));
      }
      cur = cur.getCause();
    }
    return sb.toString();
  }

  public static void main(String[] args) throws Exception {
    String propertiesFile = null;
    String appId = "oracle-jvm-client-" + System.currentTimeMillis();
    for (int i = 0; i < args.length; i++) {
      if ("--properties-file".equals(args[i]) && i + 1 < args.length) {
        propertiesFile = args[++i];
      } else if ("--app-id".equals(args[i]) && i + 1 < args.length) {
        appId = args[++i];
      } else {
        throw new IllegalArgumentException("Unknown argument: " + args[i]);
      }
    }
    if (propertiesFile == null) {
      throw new IllegalArgumentException("Missing required --properties-file <path>");
    }

    CelebornConf conf = new CelebornConf();
    Properties props = new Properties();
    try (FileInputStream in = new FileInputStream(propertiesFile)) {
      props.load(in);
    }
    for (String key : props.stringPropertyNames()) {
      conf.set(key, props.getProperty(key));
    }

    LifecycleManager lm = new LifecycleManager(appId, conf);
    ShuffleClient client = ShuffleClient.get(
        appId,
        lm.getHost(),
        lm.getPort(),
        conf,
        new UserIdentifier("default", "oracle"));

    long nextTaskId = 1L;
    Map<Integer, Set<Integer>> endedMappers = new HashMap<>();
    Map<String, PartitionLocation> mapLocations = new HashMap<>();
    try {
      reply("READY");
      BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
      String line;
      while ((line = reader.readLine()) != null) {
        String trimmed = line.trim();
        if (trimmed.isEmpty()) continue;
        String[] parts = trimmed.split(" ");
        String cmd = parts[0];
        if ("QUIT".equals(cmd)) {
          reply("OK");
          break;
        }
        try {
          switch (cmd) {
            case "PUSH": {
              int shuffleId = Integer.parseInt(parts[1]);
              int mapId = Integer.parseInt(parts[2]);
              int attemptId = Integer.parseInt(parts[3]);
              int partId = Integer.parseInt(parts[4]);
              int numMappers = Integer.parseInt(parts[5]);
              int numParts = Integer.parseInt(parts[6]);
              byte[] data = parts.length > 7 ? Base64.getDecoder().decode(parts[7]) : new byte[0];
              client.pushData(shuffleId, mapId, attemptId, partId, data, 0, data.length, numMappers, numParts);
              reply("OK");
              break;
            }
            case "MERGE": {
              int shuffleId = Integer.parseInt(parts[1]);
              int mapId = Integer.parseInt(parts[2]);
              int attemptId = Integer.parseInt(parts[3]);
              int partId = Integer.parseInt(parts[4]);
              int numMappers = Integer.parseInt(parts[5]);
              int numParts = Integer.parseInt(parts[6]);
              byte[] data = parts.length > 7 ? Base64.getDecoder().decode(parts[7]) : new byte[0];
              client.mergeData(shuffleId, mapId, attemptId, partId, data, 0, data.length, numMappers, numParts);
              reply("OK");
              break;
            }
            case "FLUSH_MERGED": {
              int shuffleId = Integer.parseInt(parts[1]);
              int mapId = Integer.parseInt(parts[2]);
              int attemptId = Integer.parseInt(parts[3]);
              client.pushMergedData(shuffleId, mapId, attemptId);
              reply("OK");
              break;
            }
            case "MAPPER_END": {
              int shuffleId = Integer.parseInt(parts[1]);
              int mapId = Integer.parseInt(parts[2]);
              int attemptId = Integer.parseInt(parts[3]);
              int numMappers = Integer.parseInt(parts[4]);
              int numParts = Integer.parseInt(parts[5]);
              client.mapperEnd(shuffleId, mapId, attemptId, numMappers, numParts);
              Set<Integer> ended = endedMappers.computeIfAbsent(shuffleId, k -> new HashSet<>());
              ended.add(mapId);
              if (ended.size() >= numMappers) {
                lm.commitManager().waitStageEnd(shuffleId);
              }
              reply("OK");
              break;
            }
            case "CLEANUP_ATTEMPT": {
              int shuffleId = Integer.parseInt(parts[1]);
              int mapId = Integer.parseInt(parts[2]);
              int attemptId = Integer.parseInt(parts[3]);
              client.cleanup(shuffleId, mapId, attemptId);
              reply("OK");
              break;
            }
            case "READ": {
              int shuffleId = Integer.parseInt(parts[1]);
              int partId = Integer.parseInt(parts[2]);
              int startMap = Integer.parseInt(parts[3]);
              int endMap = Integer.parseInt(parts[4]);
              byte[] bytes = readFully(
                  client.readPartition(shuffleId, partId, 0, nextTaskId++, startMap, endMap, NOOP_METRICS));
              reply("OK " + Base64.getEncoder().encodeToString(bytes));
              break;
            }
            case "CLEANUP_SHUFFLE": {
              int shuffleId = Integer.parseInt(parts[1]);
              endedMappers.remove(shuffleId);
              client.cleanupShuffle(shuffleId);
              lm.unregisterShuffle(shuffleId);
              reply("OK");
              break;
            }
            case "MAP_REGISTER": {
              int shuffleId = Integer.parseInt(parts[1]);
              int numMappers = Integer.parseInt(parts[2]);
              int mapId = Integer.parseInt(parts[3]);
              int attemptId = Integer.parseInt(parts[4]);
              int partId = Integer.parseInt(parts[5]);
              PartitionLocation loc = client.registerMapPartitionTask(shuffleId, numMappers, mapId, attemptId, partId);
              mapLocations.put(shuffleId + ":" + partId, loc);
              reply(
                  "OK "
                      + loc.getHost()
                      + " "
                      + loc.getRpcPort()
                      + " "
                      + loc.getPushPort()
                      + " "
                      + loc.getFetchPort()
                      + " "
                      + loc.getReplicatePort()
                      + " "
                      + loc.getUniqueId());
              break;
            }
            case "MAP_HANDSHAKE": {
              int shuffleId = Integer.parseInt(parts[1]);
              int partId = Integer.parseInt(parts[2]);
              int attemptId = Integer.parseInt(parts[3]);
              int numSubPartitions = Integer.parseInt(parts[4]);
              int bufferSize = Integer.parseInt(parts[5]);
              PartitionLocation loc = mapLocations.get(shuffleId + ":" + partId);
              if (loc == null) throw new IllegalStateException("Unregistered map partition " + shuffleId + ":" + partId);
              TransportClient tc = client.getDataClientFactory().createClient(loc.getHost(), loc.getPushPort());
              PbPushDataHandShake hs =
                  PbPushDataHandShake.newBuilder()
                      .setMode(PbPartitionLocation.Mode.Primary)
                      .setShuffleKey(appId + "-" + shuffleId)
                      .setPartitionUniqueId(loc.getUniqueId())
                      .setAttemptId(attemptId)
                      .setNumPartitions(numSubPartitions)
                      .setBufferSize(bufferSize)
                      .build();
              tc.sendRpcSync(
                  new TransportMessage(MessageType.PUSH_DATA_HAND_SHAKE, hs.toByteArray()).toByteBuffer(),
                  15000L);
              reply("OK");
              break;
            }
            case "MAP_REGION_START": {
              int shuffleId = Integer.parseInt(parts[1]);
              int partId = Integer.parseInt(parts[2]);
              int attemptId = Integer.parseInt(parts[3]);
              int regionIdx = Integer.parseInt(parts[4]);
              boolean isBroadcast = Boolean.parseBoolean(parts[5]);
              PartitionLocation loc = mapLocations.get(shuffleId + ":" + partId);
              if (loc == null) throw new IllegalStateException("Unregistered map partition " + shuffleId + ":" + partId);
              TransportClient tc = client.getDataClientFactory().createClient(loc.getHost(), loc.getPushPort());
              PbRegionStart rs =
                  PbRegionStart.newBuilder()
                      .setMode(PbPartitionLocation.Mode.Primary)
                      .setShuffleKey(appId + "-" + shuffleId)
                      .setPartitionUniqueId(loc.getUniqueId())
                      .setAttemptId(attemptId)
                      .setCurrentRegionIndex(regionIdx)
                      .setIsBroadcast(isBroadcast)
                      .build();
              tc.sendRpcSync(
                  new TransportMessage(MessageType.REGION_START, rs.toByteArray()).toByteBuffer(),
                  15000L);
              reply("OK");
              break;
            }
            case "MAP_PUSH": {
              int shuffleId = Integer.parseInt(parts[1]);
              int partId = Integer.parseInt(parts[2]);
              int subPartId = Integer.parseInt(parts[3]);
              int attemptId = Integer.parseInt(parts[4]);
              int batchId = Integer.parseInt(parts[5]);
              byte[] payload = parts.length > 6 ? Base64.getDecoder().decode(parts[6]) : new byte[0];
              PartitionLocation loc = mapLocations.get(shuffleId + ":" + partId);
              if (loc == null) throw new IllegalStateException("Unregistered map partition " + shuffleId + ":" + partId);
              TransportClient tc = client.getDataClientFactory().createClient(loc.getHost(), loc.getPushPort());
              ByteBuf buf = Unpooled.buffer(16 + payload.length);
              buf.writeInt(subPartId);
              buf.writeInt(attemptId);
              buf.writeInt(batchId);
              buf.writeInt(payload.length);
              buf.writeBytes(payload);
              PushData pd =
                  new PushData(
                      PartitionLocation.Mode.PRIMARY.mode(),
                      appId + "-" + shuffleId,
                      loc.getUniqueId(),
                      new NettyManagedBuffer(buf));
              CompletableFuture<Void> done = new CompletableFuture<>();
              tc.pushData(
                  pd,
                  15000L,
                  new RpcResponseCallback() {
                    @Override
                    public void onSuccess(ByteBuffer response) {
                      done.complete(null);
                    }

                    @Override
                    public void onFailure(Throwable e) {
                      done.completeExceptionally(e);
                    }
                  });
              done.get(15000L, TimeUnit.MILLISECONDS);
              reply("OK");
              break;
            }
            case "MAP_REGION_FINISH": {
              int shuffleId = Integer.parseInt(parts[1]);
              int partId = Integer.parseInt(parts[2]);
              int attemptId = Integer.parseInt(parts[3]);
              PartitionLocation loc = mapLocations.get(shuffleId + ":" + partId);
              if (loc == null) throw new IllegalStateException("Unregistered map partition " + shuffleId + ":" + partId);
              TransportClient tc = client.getDataClientFactory().createClient(loc.getHost(), loc.getPushPort());
              PbRegionFinish rf =
                  PbRegionFinish.newBuilder()
                      .setMode(PbPartitionLocation.Mode.Primary)
                      .setShuffleKey(appId + "-" + shuffleId)
                      .setPartitionUniqueId(loc.getUniqueId())
                      .setAttemptId(attemptId)
                      .build();
              tc.sendRpcSync(
                  new TransportMessage(MessageType.REGION_FINISH, rf.toByteArray()).toByteBuffer(),
                  15000L);
              reply("OK");
              break;
            }
            case "MAP_END": {
              int shuffleId = Integer.parseInt(parts[1]);
              int mapId = Integer.parseInt(parts[2]);
              int attemptId = Integer.parseInt(parts[3]);
              int numMappers = Integer.parseInt(parts[4]);
              int numPartitions = Integer.parseInt(parts[5]);
              int partId = Integer.parseInt(parts[6]);
              client.mapPartitionMapperEnd(shuffleId, mapId, attemptId, numMappers, numPartitions, partId);
              Set<Integer> ended = endedMappers.computeIfAbsent(shuffleId, k -> new HashSet<>());
              ended.add(mapId);
              if (ended.size() >= numMappers) {
                lm.commitManager().waitStageEnd(shuffleId);
              }
              reply("OK");
              break;
            }
            default:
              reply("ERR Unknown command: " + cmd);
              break;
          }
        } catch (Throwable error) {
          reply("ERR " + sanitizeError(error));
        }
      }
    } finally {
      client.shutdown();
      lm.stop();
    }
  }
}
