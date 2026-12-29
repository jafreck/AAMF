import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import org.apache.celeborn.client.LifecycleManager;
import org.apache.celeborn.client.ShuffleClient;
import org.apache.celeborn.client.read.CelebornInputStream;
import org.apache.celeborn.client.read.MetricsCallback;
import org.apache.celeborn.common.CelebornConf;
import org.apache.celeborn.common.identity.UserIdentifier;

public class ShuffleClientDriver {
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

  private static byte[] makeRecord(String tag, int repeat) {
    StringBuilder sb = new StringBuilder(tag.length() * repeat);
    for (int i = 0; i < repeat; i++) {
      sb.append(tag).append('#').append(i).append('\n');
    }
    return sb.toString().getBytes(StandardCharsets.UTF_8);
  }

  public static void main(String[] args) throws Exception {
    if (args.length < 2) {
      throw new IllegalArgumentException(
          "Usage: ShuffleClientDriver <masterEndpoint> <codec> [replicate] [splitThreshold] [key=value ...]");
    }
    String masterEndpoint = args[0];
    String codec = args[1];
    boolean replicate = args.length >= 3 && Boolean.parseBoolean(args[2]);
    String splitThreshold = args.length >= 4 && !args[3].isEmpty() ? args[3] : null;
    String appId = "live-jvm-client-" + codec.toLowerCase() + "-" + (replicate ? "rep-" : "") + System.currentTimeMillis();

    CelebornConf conf = new CelebornConf();
    conf.set("celeborn.master.endpoints", masterEndpoint);
    conf.set("celeborn.client.push.replicate.enabled", String.valueOf(replicate));
    conf.set("celeborn.client.shuffle.compression.codec", codec);
    conf.set("celeborn.client.shuffle.rangeReadFilter.enabled", "true");
    conf.set("celeborn.client.push.buffer.max.size", "8k");
    if (splitThreshold != null) {
      conf.set("celeborn.client.shuffle.partitionSplit.threshold", splitThreshold);
      conf.set("celeborn.client.shuffle.partitionSplit.mode", "HARD");
    }
    for (int i = 4; i < args.length; i++) {
      int eq = args[i].indexOf('=');
      if (eq > 0) {
        conf.set(args[i].substring(0, eq), args[i].substring(eq + 1));
      }
    }

    LifecycleManager lm = new LifecycleManager(appId, conf);
    ShuffleClient client = ShuffleClient.get(
        appId,
        lm.getHost(),
        lm.getPort(),
        conf,
        new UserIdentifier("default", "oracle"));

    try {
      int shuffleId = 1;
      int numMappers = 3;
      int numPartitions = 2;
      int repeatPerPush = splitThreshold != null ? 1024 : 128;
      int rounds = splitThreshold != null ? 4 : 1;
      Map<String, String> expectedTokens = new HashMap<>();

      for (int mapId = 0; mapId < numMappers; mapId++) {
        for (int round = 0; round < rounds; round++) {
          for (int partId = 0; partId < numPartitions; partId++) {
            String token = "M" + mapId + "-R" + round + "-P" + partId + "-" + codec;
            expectedTokens.put(mapId + ":" + round + ":" + partId, token);
            byte[] data = makeRecord(token, repeatPerPush);
            if (partId == 0) {
              client.pushData(shuffleId, mapId, 0, partId, data, 0, data.length, numMappers, numPartitions);
            } else {
              client.mergeData(shuffleId, mapId, 0, partId, data, 0, data.length, numMappers, numPartitions);
            }
          }
          client.pushMergedData(shuffleId, mapId, 0);
        }
        client.mapperEnd(shuffleId, mapId, 0, numMappers, numPartitions);
      }

      for (int partId = 0; partId < numPartitions; partId++) {
        String full = new String(
            readFully(client.readPartition(shuffleId, partId, 0, partId, 0, Integer.MAX_VALUE, NOOP_METRICS)),
            StandardCharsets.UTF_8);
        for (int mapId = 0; mapId < numMappers; mapId++) {
          for (int round = 0; round < rounds; round++) {
            String token = expectedTokens.get(mapId + ":" + round + ":" + partId);
            if (!full.contains(token)) {
              throw new AssertionError("Full read missing token " + token + " for partition " + partId);
            }
          }
        }
      }

      String sub = new String(
          readFully(client.readPartition(shuffleId, 0, 0, 100L, 1, 2, NOOP_METRICS)),
          StandardCharsets.UTF_8);
      for (int round = 0; round < rounds; round++) {
        if (!sub.contains(expectedTokens.get("1:" + round + ":0"))) {
          throw new AssertionError("Sub-range [1,2) read missing map 1 token for round " + round);
        }
        if (sub.contains(expectedTokens.get("0:" + round + ":0")) || sub.contains(expectedTokens.get("2:" + round + ":0"))) {
          throw new AssertionError("Sub-range [1,2) read leaked out-of-range mapper data for round " + round);
        }
      }

      client.cleanupShuffle(shuffleId);
      System.out.println(
          "JVM_SHUFFLE_CLIENT_OK codec=" + codec + " replicate=" + replicate + " split=" + splitThreshold + " appId=" + appId);
    } finally {
      client.shutdown();
      lm.stop();
    }
  }
}
