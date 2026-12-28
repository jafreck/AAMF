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
      throw new IllegalArgumentException("Usage: ShuffleClientDriver <masterEndpoint> <codec>");
    }
    String masterEndpoint = args[0];
    String codec = args[1];
    String appId = "live-jvm-client-" + codec.toLowerCase() + "-" + System.currentTimeMillis();

    CelebornConf conf = new CelebornConf();
    conf.set("celeborn.master.endpoints", masterEndpoint);
    conf.set("celeborn.client.push.replicate.enabled", "false");
    conf.set("celeborn.client.shuffle.compression.codec", codec);
    conf.set("celeborn.client.shuffle.rangeReadFilter.enabled", "true");
    conf.set("celeborn.client.push.buffer.max.size", "8k");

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
      Map<String, String> expectedTokens = new HashMap<>();

      for (int mapId = 0; mapId < numMappers; mapId++) {
        for (int partId = 0; partId < numPartitions; partId++) {
          String token = "M" + mapId + "-P" + partId + "-" + codec;
          expectedTokens.put(mapId + ":" + partId, token);
          byte[] data = makeRecord(token, 128);
          if (partId == 0) {
            client.pushData(shuffleId, mapId, 0, partId, data, 0, data.length, numMappers, numPartitions);
          } else {
            client.mergeData(shuffleId, mapId, 0, partId, data, 0, data.length, numMappers, numPartitions);
          }
        }
        client.pushMergedData(shuffleId, mapId, 0);
        client.mapperEnd(shuffleId, mapId, 0, numMappers, numPartitions);
      }

      for (int partId = 0; partId < numPartitions; partId++) {
        String full = new String(
            readFully(client.readPartition(shuffleId, partId, 0, partId, 0, Integer.MAX_VALUE, NOOP_METRICS)),
            StandardCharsets.UTF_8);
        for (int mapId = 0; mapId < numMappers; mapId++) {
          String token = expectedTokens.get(mapId + ":" + partId);
          if (!full.contains(token)) {
            throw new AssertionError("Full read missing token " + token + " for partition " + partId);
          }
        }
      }

      String sub = new String(
          readFully(client.readPartition(shuffleId, 0, 0, 100L, 1, 2, NOOP_METRICS)),
          StandardCharsets.UTF_8);
      if (!sub.contains(expectedTokens.get("1:0"))) {
        throw new AssertionError("Sub-range [1,2) read missing map 1 token");
      }
      if (sub.contains(expectedTokens.get("0:0")) || sub.contains(expectedTokens.get("2:0"))) {
        throw new AssertionError("Sub-range [1,2) read leaked out-of-range mapper data");
      }

      client.cleanupShuffle(shuffleId);
      System.out.println("JVM_SHUFFLE_CLIENT_OK codec=" + codec + " appId=" + appId);
    } finally {
      client.shutdown();
      lm.stop();
    }
  }
}
