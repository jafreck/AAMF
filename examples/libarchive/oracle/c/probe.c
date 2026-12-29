#include <archive.h>
#include <archive_entry.h>
#include <ctype.h>
#include <errno.h>
#include <locale.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <unistd.h>

#define MAX_SPARSE_EXPAND_BYTES (64u * 1024u * 1024u)

typedef struct {
  uint32_t state[8];
  uint64_t count;
  uint8_t buffer[64];
} sha256_ctx;

static const uint32_t SHA256_K[64] = {
  0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
  0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
  0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
  0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
  0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
  0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
  0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
  0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u
};

static uint32_t rotr32(uint32_t value, unsigned int bits) {
  return (value >> bits) | (value << (32u - bits));
}

static void sha256_transform(sha256_ctx *ctx, const uint8_t block[64]) {
  uint32_t w[64];
  for (int i = 0; i < 16; i++) {
    w[i] = ((uint32_t)block[i * 4] << 24) | ((uint32_t)block[i * 4 + 1] << 16) |
           ((uint32_t)block[i * 4 + 2] << 8) | (uint32_t)block[i * 4 + 3];
  }
  for (int i = 16; i < 64; i++) {
    uint32_t s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >> 3);
    uint32_t s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >> 10);
    w[i] = w[i - 16] + s0 + w[i - 7] + s1;
  }
  uint32_t a = ctx->state[0], b = ctx->state[1], c = ctx->state[2], d = ctx->state[3];
  uint32_t e = ctx->state[4], f = ctx->state[5], g = ctx->state[6], h = ctx->state[7];
  for (int i = 0; i < 64; i++) {
    uint32_t s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
    uint32_t ch = (e & f) ^ ((~e) & g);
    uint32_t t1 = h + s1 + ch + SHA256_K[i] + w[i];
    uint32_t s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
    uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
    uint32_t t2 = s0 + maj;
    h = g; g = f; f = e; e = d + t1;
    d = c; c = b; b = a; a = t1 + t2;
  }
  ctx->state[0] += a; ctx->state[1] += b; ctx->state[2] += c; ctx->state[3] += d;
  ctx->state[4] += e; ctx->state[5] += f; ctx->state[6] += g; ctx->state[7] += h;
}

static void sha256_init(sha256_ctx *ctx) {
  ctx->state[0] = 0x6a09e667u; ctx->state[1] = 0xbb67ae85u;
  ctx->state[2] = 0x3c6ef372u; ctx->state[3] = 0xa54ff53au;
  ctx->state[4] = 0x510e527fu; ctx->state[5] = 0x9b05688cu;
  ctx->state[6] = 0x1f83d9abu; ctx->state[7] = 0x5be0cd19u;
  ctx->count = 0;
}

static void sha256_update(sha256_ctx *ctx, const uint8_t *data, size_t len) {
  size_t fill = (size_t)(ctx->count & 63u);
  ctx->count += len;
  while (len > 0) {
    size_t take = 64u - fill;
    if (take > len) take = len;
    memcpy(ctx->buffer + fill, data, take);
    fill += take;
    data += take;
    len -= take;
    if (fill == 64u) {
      sha256_transform(ctx, ctx->buffer);
      fill = 0;
    }
  }
}

static void sha256_hex(sha256_ctx *ctx, char out[65]) {
  uint64_t bit_len = ctx->count * 8u;
  uint8_t pad = 0x80u;
  sha256_update(ctx, &pad, 1);
  uint8_t zero = 0;
  while ((ctx->count & 63u) != 56u) sha256_update(ctx, &zero, 1);
  uint8_t length_bytes[8];
  for (int i = 0; i < 8; i++) length_bytes[i] = (uint8_t)((bit_len >> (56 - i * 8)) & 0xffu);
  sha256_update(ctx, length_bytes, 8);
  static const char hex[] = "0123456789abcdef";
  for (int i = 0; i < 8; i++) {
    for (int shift = 28; shift >= 0; shift -= 4) {
      *out++ = hex[(ctx->state[i] >> shift) & 0xfu];
    }
  }
  *out = '\0';
}

static size_t utf8_valid_len(const unsigned char *p) {
  unsigned char b0 = p[0];
  if (b0 < 0x80u) return 1;
  if ((b0 & 0xe0u) == 0xc0u) {
    unsigned char b1 = p[1];
    if ((b1 & 0xc0u) == 0x80u && b0 >= 0xc2u) return 2;
    return 0;
  }
  if ((b0 & 0xf0u) == 0xe0u) {
    unsigned char b1 = p[1];
    unsigned char b2 = b1 ? p[2] : 0;
    if ((b1 & 0xc0u) == 0x80u && (b2 & 0xc0u) == 0x80u) {
      if (b0 == 0xe0u && b1 < 0xa0u) return 0;
      if (b0 == 0xedu && b1 >= 0xa0u) return 0;
      return 3;
    }
    return 0;
  }
  if ((b0 & 0xf8u) == 0xf0u) {
    unsigned char b1 = p[1];
    unsigned char b2 = b1 ? p[2] : 0;
    unsigned char b3 = b2 ? p[3] : 0;
    if ((b1 & 0xc0u) == 0x80u && (b2 & 0xc0u) == 0x80u && (b3 & 0xc0u) == 0x80u) {
      if (b0 == 0xf0u && b1 < 0x90u) return 0;
      if (b0 > 0xf4u || (b0 == 0xf4u && b1 >= 0x90u)) return 0;
      return 4;
    }
    return 0;
  }
  return 0;
}

static void fprint_json_string(FILE *out, const char *value) {
  if (!value) {
    fputs("null", out);
    return;
  }
  fputc('"', out);
  const unsigned char *p = (const unsigned char *)value;
  while (*p) {
    unsigned char ch = *p;
    if (ch == '"') { fputs("\\\"", out); p++; }
    else if (ch == '\\') { fputs("\\\\", out); p++; }
    else if (ch == '\b') { fputs("\\b", out); p++; }
    else if (ch == '\f') { fputs("\\f", out); p++; }
    else if (ch == '\n') { fputs("\\n", out); p++; }
    else if (ch == '\r') { fputs("\\r", out); p++; }
    else if (ch == '\t') { fputs("\\t", out); p++; }
    else if (ch < 0x20u) { fprintf(out, "\\u%04x", (unsigned int)ch); p++; }
    else if (ch < 0x80u) { fputc((int)ch, out); p++; }
    else {
      size_t n = utf8_valid_len(p);
      if (n > 0) {
        fwrite(p, 1, n, out);
        p += n;
      } else {
        fprintf(out, "\\u%04x", (unsigned int)ch);
        p++;
      }
    }
  }
  fputc('"', out);
}

static void fprint_hex_string(FILE *out, const uint8_t *data, size_t len) {
  static const char hex[] = "0123456789abcdef";
  fputc('"', out);
  for (size_t i = 0; i < len; i++) {
    fputc(hex[(data[i] >> 4) & 0xfu], out);
    fputc(hex[data[i] & 0xfu], out);
  }
  fputc('"', out);
}

static const char *entry_utf8_pathname(struct archive_entry *entry) {
  const char *p = archive_entry_pathname_utf8(entry);
  return p ? p : archive_entry_pathname(entry);
}

static const char *entry_utf8_symlink(struct archive_entry *entry) {
  const char *p = archive_entry_symlink_utf8(entry);
  return p ? p : archive_entry_symlink(entry);
}

static const char *entry_utf8_hardlink(struct archive_entry *entry) {
  const char *p = archive_entry_hardlink_utf8(entry);
  return p ? p : archive_entry_hardlink(entry);
}

static const char *filetype_name(mode_t ft) {
  switch (ft) {
    case AE_IFREG: return "file";
    case AE_IFDIR: return "dir";
    case AE_IFLNK: return "symlink";
    case AE_IFCHR: return "char";
    case AE_IFBLK: return "block";
    case AE_IFIFO: return "fifo";
    case AE_IFSOCK: return "socket";
    default: return "other";
  }
}

static mode_t parse_filetype(const char *name) {
  if (!name || strcmp(name, "file") == 0) return AE_IFREG;
  if (strcmp(name, "dir") == 0) return AE_IFDIR;
  if (strcmp(name, "symlink") == 0) return AE_IFLNK;
  if (strcmp(name, "char") == 0) return AE_IFCHR;
  if (strcmp(name, "block") == 0) return AE_IFBLK;
  if (strcmp(name, "fifo") == 0) return AE_IFIFO;
  if (strcmp(name, "socket") == 0) return AE_IFSOCK;
  return AE_IFREG;
}

typedef struct {
  FILE *fp;
  uint8_t *buf;
  size_t chunk_size;
  la_int64_t file_size;
} chunk_reader;

static la_ssize_t read_chunk_cb(struct archive *a, void *client_data, const void **buff) {
  (void)a;
  chunk_reader *reader = (chunk_reader *)client_data;
  size_t n = fread(reader->buf, 1, reader->chunk_size, reader->fp);
  if (n == 0 && ferror(reader->fp)) return -1;
  *buff = reader->buf;
  return (la_ssize_t)n;
}

static la_int64_t skip_chunk_cb(struct archive *a, void *client_data, la_int64_t request) {
  (void)a;
  chunk_reader *reader = (chunk_reader *)client_data;
  if (request <= 0) return 0;
  off_t cur = ftello(reader->fp);
  if (cur < 0) return 0;
  la_int64_t remaining = reader->file_size >= (la_int64_t)cur ? (reader->file_size - (la_int64_t)cur) : 0;
  la_int64_t step = request > remaining ? remaining : request;
  if (step <= 0) return 0;
  if (fseeko(reader->fp, (off_t)step, SEEK_CUR) == 0) return step;
  return 0;
}

static la_int64_t seek_chunk_cb(struct archive *a, void *client_data, la_int64_t offset, int whence) {
  (void)a;
  chunk_reader *reader = (chunk_reader *)client_data;
  if (fseeko(reader->fp, (off_t)offset, whence) != 0) return ARCHIVE_FATAL;
  off_t pos = ftello(reader->fp);
  return pos < 0 ? ARCHIVE_FATAL : (la_int64_t)pos;
}

static int close_chunk_cb(struct archive *a, void *client_data) {
  (void)a;
  chunk_reader *reader = (chunk_reader *)client_data;
  if (reader->fp) fclose(reader->fp);
  free(reader->buf);
  return ARCHIVE_OK;
}

static int cmd_version(void) {
  fputs("{\"version\":", stdout);
  fprint_json_string(stdout, archive_version_string());
  fputs(",\"details\":", stdout);
  fprint_json_string(stdout, archive_version_details());
  fputs("}\n", stdout);
  return 0;
}

static void record_warning(FILE *warn_mem, int *warn_count, struct archive *a) {
  if ((*warn_count)++ > 0) fputc(',', warn_mem);
  fprint_json_string(warn_mem, archive_error_string(a) ? archive_error_string(a) : "warning");
}

static int cmd_inspect(int argc, char **argv) {
  int raw = 0;
  int skip_data = 0;
  int no_seek = 0;
  int report_rusage = 0;
  size_t chunk_size = 16384;
  uint64_t max_expand_bytes = MAX_SPARSE_EXPAND_BYTES;
  const char *passphrases[16];
  int passphrase_count = 0;
  const char *options[16];
  int option_count = 0;
  const char *input_path = NULL;
  for (int i = 0; i < argc; i++) {
    if (strcmp(argv[i], "--raw") == 0) raw = 1;
    else if (strcmp(argv[i], "--skip-data") == 0) skip_data = 1;
    else if (strcmp(argv[i], "--no-seek") == 0) no_seek = 1;
    else if (strcmp(argv[i], "--report-rusage") == 0) report_rusage = 1;
    else if (strcmp(argv[i], "--chunk-size") == 0 && i + 1 < argc) {
      long v = strtol(argv[++i], NULL, 10);
      if (v <= 0) return 2;
      chunk_size = (size_t)v;
    } else if (strcmp(argv[i], "--max-expand-bytes") == 0 && i + 1 < argc) {
      long long v = strtoll(argv[++i], NULL, 10);
      if (v <= 0) return 2;
      max_expand_bytes = (uint64_t)v;
    } else if (strcmp(argv[i], "--passphrase") == 0 && i + 1 < argc) {
      if (passphrase_count < 16) passphrases[passphrase_count++] = argv[++i];
    } else if (strcmp(argv[i], "--option") == 0 && i + 1 < argc) {
      if (option_count < 16) options[option_count++] = argv[++i];
    } else if (!input_path) {
      input_path = argv[i];
    }
  }
  if (!input_path) return 2;

  struct archive *a = archive_read_new();
  if (!a) return 2;
  archive_read_support_filter_all(a);
  if (raw) archive_read_support_format_raw(a);
  else archive_read_support_format_all(a);
  for (int i = 0; i < passphrase_count; i++) {
    if (archive_read_add_passphrase(a, passphrases[i]) != ARCHIVE_OK) {
      fputs("{\"status\":\"error\",\"warning_count\":0,\"warnings\":[],\"error\":", stdout);
      fprint_json_string(stdout, archive_error_string(a));
      fputs(",\"entries\":[]}\n", stdout);
      archive_read_free(a);
      return 1;
    }
  }
  for (int i = 0; i < option_count; i++) {
    if (archive_read_set_options(a, options[i]) != ARCHIVE_OK) {
      fputs("{\"status\":\"error\",\"warning_count\":0,\"warnings\":[],\"error\":", stdout);
      fprint_json_string(stdout, archive_error_string(a));
      fputs(",\"entries\":[]}\n", stdout);
      archive_read_free(a);
      return 1;
    }
  }

  chunk_reader reader;
  reader.fp = fopen(input_path, "rb");
  if (!reader.fp) {
    archive_read_free(a);
    return 2;
  }
  reader.file_size = 0;
  if (fseeko(reader.fp, 0, SEEK_END) == 0) {
    off_t end_pos = ftello(reader.fp);
    if (end_pos > 0) reader.file_size = (la_int64_t)end_pos;
    rewind(reader.fp);
  }
  reader.chunk_size = chunk_size;
  reader.buf = (uint8_t *)malloc(chunk_size);
  if (!reader.buf) {
    fclose(reader.fp);
    archive_read_free(a);
    return 2;
  }

  archive_read_set_read_callback(a, read_chunk_cb);
  if (!no_seek) {
    archive_read_set_skip_callback(a, skip_chunk_cb);
    archive_read_set_seek_callback(a, seek_chunk_cb);
  }
  archive_read_set_close_callback(a, close_chunk_cb);
  archive_read_set_callback_data(a, &reader);

  char *warn_buf = NULL;
  size_t warn_len = 0;
  FILE *warn_mem = open_memstream(&warn_buf, &warn_len);
  if (!warn_mem) {
    archive_read_free(a);
    return 2;
  }
  int warn_count = 0;

  int open_rc = archive_read_open1(a);
  if (open_rc == ARCHIVE_WARN) {
    record_warning(warn_mem, &warn_count, a);
  } else if (open_rc != ARCHIVE_OK) {
    fclose(warn_mem);
    free(warn_buf);
    fputs("{\"status\":\"error\",\"warning_count\":0,\"warnings\":[],\"error\":", stdout);
    fprint_json_string(stdout, archive_error_string(a));
    fputs(",\"entries\":[]}\n", stdout);
    archive_read_free(a);
    return 1;
  }

  struct archive_entry *entry = NULL;
  int final_rc = ARCHIVE_EOF;
  int entry_index = 0;
  char *entries_buf = NULL;
  size_t entries_len = 0;
  FILE *mem = open_memstream(&entries_buf, &entries_len);
  if (!mem) {
    fclose(warn_mem);
    free(warn_buf);
    archive_read_free(a);
    return 2;
  }
  fputc('[', mem);
  while (1) {
    int rc = archive_read_next_header(a, &entry);
    if (rc == ARCHIVE_EOF) { final_rc = ARCHIVE_EOF; break; }
    if (rc == ARCHIVE_WARN) record_warning(warn_mem, &warn_count, a);
    else if (rc != ARCHIVE_OK) { final_rc = rc; break; }
    if (entry_index > 0) fputc(',', mem);
    entry_index++;
    fputc('{', mem);

    fputs("\"pathname\":", mem);
    fprint_json_string(mem, entry_utf8_pathname(entry));
    fputs(",\"filetype\":", mem);
    fprint_json_string(mem, filetype_name(archive_entry_filetype(entry)));
    fprintf(mem, ",\"mode\":%u,\"nlink\":%u",
      (unsigned int)(archive_entry_perm(entry) & 07777u),
      archive_entry_nlink(entry));
    if (archive_entry_size_is_set(entry)) {
      fprintf(mem, ",\"size\":%lld", (long long)archive_entry_size(entry));
    } else {
      fputs(",\"size\":null", mem);
    }
    fprintf(mem, ",\"uid\":%lld,\"gid\":%lld", (long long)archive_entry_uid(entry), (long long)archive_entry_gid(entry));
    fputs(",\"uname\":", mem);
    fprint_json_string(mem, archive_entry_uname(entry));
    fputs(",\"gname\":", mem);
    fprint_json_string(mem, archive_entry_gname(entry));
    if (archive_entry_mtime_is_set(entry)) {
      fprintf(mem, ",\"mtime\":%lld,\"mtime_nsec\":%ld", (long long)archive_entry_mtime(entry), archive_entry_mtime_nsec(entry));
    } else {
      fputs(",\"mtime\":null,\"mtime_nsec\":0", mem);
    }
    if (archive_entry_atime_is_set(entry)) {
      fprintf(mem, ",\"atime\":%lld,\"atime_nsec\":%ld", (long long)archive_entry_atime(entry), archive_entry_atime_nsec(entry));
    } else {
      fputs(",\"atime\":null,\"atime_nsec\":0", mem);
    }
    if (archive_entry_ctime_is_set(entry)) {
      fprintf(mem, ",\"ctime\":%lld,\"ctime_nsec\":%ld", (long long)archive_entry_ctime(entry), archive_entry_ctime_nsec(entry));
    } else {
      fputs(",\"ctime\":null,\"ctime_nsec\":0", mem);
    }
    fputs(",\"symlink\":", mem);
    fprint_json_string(mem, entry_utf8_symlink(entry));
    fputs(",\"hardlink\":", mem);
    fprint_json_string(mem, entry_utf8_hardlink(entry));
    fprintf(mem, ",\"rdevmajor\":%u,\"rdevminor\":%u", archive_entry_rdevmajor(entry), archive_entry_rdevminor(entry));
    fprintf(mem, ",\"is_encrypted\":%s,\"is_metadata_encrypted\":%s",
      archive_entry_is_data_encrypted(entry) > 0 ? "true" : "false",
      archive_entry_is_metadata_encrypted(entry) > 0 ? "true" : "false");
    fputs(",\"fflags\":", mem);
    fprint_json_string(mem, archive_entry_fflags_text(entry));
    char *acl_text = archive_entry_acl_to_text(entry, NULL, ARCHIVE_ENTRY_ACL_TYPE_ACCESS);
    fputs(",\"acl\":", mem);
    fprint_json_string(mem, acl_text && acl_text[0] ? acl_text : NULL);
    free(acl_text);
    char *acl_def = archive_entry_acl_to_text(entry, NULL, ARCHIVE_ENTRY_ACL_TYPE_DEFAULT);
    fputs(",\"acl_default\":", mem);
    fprint_json_string(mem, acl_def && acl_def[0] ? acl_def : NULL);
    free(acl_def);

    fputs(",\"xattrs\":[", mem);
    int xattr_count = archive_entry_xattr_reset(entry);
    for (int xi = 0; xi < xattr_count; xi++) {
      const char *xname = NULL;
      const void *xval = NULL;
      size_t xlen = 0;
      if (archive_entry_xattr_next(entry, &xname, &xval, &xlen) != ARCHIVE_OK) break;
      if (xi > 0) fputc(',', mem);
      fputs("{\"name\":", mem);
      fprint_json_string(mem, xname);
      fputs(",\"hex\":", mem);
      fprint_hex_string(mem, (const uint8_t *)xval, xlen);
      fputc('}', mem);
    }
    fputs("],\"sparse\":[", mem);
    int sparse_count = archive_entry_sparse_reset(entry);
    for (int si = 0; si < sparse_count; si++) {
      la_int64_t soff = 0;
      la_int64_t slen = 0;
      if (archive_entry_sparse_next(entry, &soff, &slen) != ARCHIVE_OK) break;
      if (si > 0) fputc(',', mem);
      fprintf(mem, "{\"offset\":%lld,\"length\":%lld}", (long long)soff, (long long)slen);
    }
    fputs("]", mem);

    if (skip_data) {
      int sk = archive_read_data_skip(a);
      if (sk == ARCHIVE_WARN) {
        record_warning(warn_mem, &warn_count, a);
      } else if (sk != ARCHIVE_OK) {
        final_rc = sk;
        fputs(",\"data_bytes\":null,\"sha256\":null}", mem);
        break;
      }
      fputs(",\"data_bytes\":null,\"sha256\":null}", mem);
    } else {
      sha256_ctx hctx;
      sha256_init(&hctx);
      uint64_t total_bytes = 0;
      const void *block = NULL;
      size_t bsize = 0;
      la_int64_t boff = 0;
      la_int64_t cursor = 0;
      uint8_t zeros[4096];
      memset(zeros, 0, sizeof(zeros));
      int data_rc = ARCHIVE_OK;
      int cap_exceeded = 0;
      while (1) {
        data_rc = archive_read_data_block(a, &block, &bsize, &boff);
        if (data_rc == ARCHIVE_EOF) break;
        if (data_rc == ARCHIVE_WARN) record_warning(warn_mem, &warn_count, a);
        else if (data_rc != ARCHIVE_OK) break;
        if (boff > cursor) {
          uint64_t gap_total = (uint64_t)(boff - cursor);
          if (total_bytes + gap_total > max_expand_bytes) {
            cap_exceeded = 1;
            break;
          }
          while (cursor < boff) {
            size_t gap = (size_t)((boff - cursor) > (la_int64_t)sizeof(zeros) ? (la_int64_t)sizeof(zeros) : (boff - cursor));
            sha256_update(&hctx, zeros, gap);
            cursor += (la_int64_t)gap;
            total_bytes += gap;
          }
        }
        if (bsize > 0) {
          if (total_bytes + bsize > max_expand_bytes) {
            cap_exceeded = 1;
            break;
          }
          sha256_update(&hctx, (const uint8_t *)block, bsize);
          cursor += (la_int64_t)bsize;
          total_bytes += bsize;
        }
      }
      if (cap_exceeded || data_rc != ARCHIVE_EOF) {
        final_rc = cap_exceeded ? ARCHIVE_FAILED : data_rc;
        fputs(",\"data_bytes\":null,\"sha256\":null}", mem);
        break;
      }
      if (archive_entry_filetype(entry) == AE_IFREG &&
          archive_entry_sparse_count(entry) > 0 &&
          archive_entry_size_is_set(entry)) {
        la_int64_t target_size = archive_entry_size(entry);
        if (target_size > cursor) {
          if ((uint64_t)target_size > max_expand_bytes) {
            final_rc = ARCHIVE_FAILED;
            fputs(",\"data_bytes\":null,\"sha256\":null}", mem);
            break;
          }
          while (cursor < target_size) {
            size_t gap = (size_t)((target_size - cursor) > (la_int64_t)sizeof(zeros) ? (la_int64_t)sizeof(zeros) : (target_size - cursor));
            sha256_update(&hctx, zeros, gap);
            cursor += (la_int64_t)gap;
            total_bytes += gap;
          }
        }
      }
      char digest[65];
      sha256_hex(&hctx, digest);
      fprintf(mem, ",\"data_bytes\":%llu,\"sha256\":", (unsigned long long)total_bytes);
      fprint_json_string(mem, digest);
      fputc('}', mem);
    }
  }
  fputc(']', mem);
  fclose(mem);
  const char *fmt_name_raw = archive_format_name(a);
  char *fmt_name = fmt_name_raw ? strdup(fmt_name_raw) : NULL;
  int fmt_code = archive_format(a);
  char *filters_buf = NULL;
  size_t filters_len = 0;
  FILE *filters_mem = open_memstream(&filters_buf, &filters_len);
  if (filters_mem) {
    int fcount = archive_filter_count(a);
    int printed_filters = 0;
    for (int fi = 0; fi < fcount; fi++) {
      const char *fname = archive_filter_name(a, fi);
      if (!fname || strcmp(fname, "none") == 0) continue;
      if (printed_filters > 0) fputc(',', filters_mem);
      fprint_json_string(filters_mem, fname);
      printed_filters++;
    }
    fclose(filters_mem);
  }
  const char *prior_err = archive_error_string(a);
  char *err_copy = prior_err ? strdup(prior_err) : NULL;
  int close_rc = archive_read_close(a);
  if (close_rc == ARCHIVE_WARN) {
    record_warning(warn_mem, &warn_count, a);
  } else if (close_rc != ARCHIVE_OK && (final_rc == ARCHIVE_EOF || final_rc == ARCHIVE_OK)) {
    final_rc = close_rc;
    if (archive_error_string(a)) {
      free(err_copy);
      err_copy = strdup(archive_error_string(a));
    }
  }
  fclose(warn_mem);

  int ok = (final_rc == ARCHIVE_EOF || final_rc == ARCHIVE_OK);
  fputs("{\"status\":", stdout);
  fprint_json_string(stdout, ok ? "ok" : "error");
  fputs(",\"format\":", stdout);
  fprint_json_string(stdout, fmt_name);
  printf(",\"format_code\":%d,\"filters\":[", fmt_code);
  if (filters_buf) fwrite(filters_buf, 1, filters_len, stdout);
  printf("],\"warning_count\":%d,\"warnings\":[", warn_count);
  fwrite(warn_buf, 1, warn_len, stdout);
  fputs("],\"error\":", stdout);
  fprint_json_string(stdout, ok ? NULL : err_copy);
  fputs(",\"entries\":", stdout);
  fwrite(entries_buf, 1, entries_len, stdout);
  if (report_rusage) {
    struct rusage ru;
    uint64_t max_rss_bytes = 0;
    if (getrusage(RUSAGE_SELF, &ru) == 0) {
#ifdef __APPLE__
      max_rss_bytes = (uint64_t)ru.ru_maxrss;
#else
      max_rss_bytes = (uint64_t)ru.ru_maxrss * 1024u;
#endif
    }
    printf(",\"max_rss_bytes\":%llu", (unsigned long long)max_rss_bytes);
  }
  fputs("}\n", stdout);
  free(fmt_name);
  free(filters_buf);
  free(err_copy);
  free(warn_buf);
  free(entries_buf);
  archive_read_free(a);
  return ok ? 0 : 1;
}

static char *read_entire_file(const char *path, size_t *len_out) {
  FILE *fp = fopen(path, "rb");
  if (!fp) return NULL;
  if (fseek(fp, 0, SEEK_END) != 0) { fclose(fp); return NULL; }
  long sz = ftell(fp);
  if (sz < 0) { fclose(fp); return NULL; }
  rewind(fp);
  char *buf = (char *)malloc((size_t)sz + 1u);
  if (!buf) { fclose(fp); return NULL; }
  size_t n = fread(buf, 1, (size_t)sz, fp);
  fclose(fp);
  buf[n] = '\0';
  if (len_out) *len_out = n;
  return buf;
}

static uint8_t *decode_base64(const char *input, size_t *out_len) {
  static const int8_t table[256] = {
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,62,-1,-1,-1,63,
    52,53,54,55,56,57,58,59,60,61,-1,-1,-1,-1,-1,-1,
    -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9,10,11,12,13,14,
    15,16,17,18,19,20,21,22,23,24,25,-1,-1,-1,-1,-1,
    -1,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,
    41,42,43,44,45,46,47,48,49,50,51,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1
  };
  size_t len = strlen(input);
  uint8_t *out = (uint8_t *)malloc((len * 3u) / 4u + 4u);
  if (!out) return NULL;
  size_t o = 0;
  uint32_t acc = 0;
  int bits = 0;
  for (size_t i = 0; i < len; i++) {
    unsigned char ch = (unsigned char)input[i];
    if (ch == '=') break;
    int8_t val = table[ch];
    if (val < 0) continue;
    acc = (acc << 6) | (uint32_t)val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (uint8_t)((acc >> bits) & 0xffu);
    }
  }
  *out_len = o;
  return out;
}

static uint8_t *decode_hex(const char *input, size_t *out_len) {
  size_t len = strlen(input);
  size_t n = len / 2u;
  uint8_t *out = (uint8_t *)malloc(n + 1u);
  if (!out) return NULL;
  for (size_t i = 0; i < n; i++) {
    unsigned int byte = 0;
    sscanf(input + i * 2u, "%2x", &byte);
    out[i] = (uint8_t)byte;
  }
  *out_len = n;
  return out;
}

static char *next_line(char **cursor) {
  if (!*cursor || **cursor == '\0') return NULL;
  char *line = *cursor;
  char *nl = strchr(line, '\n');
  if (nl) {
    *nl = '\0';
    if (nl > line && nl[-1] == '\r') nl[-1] = '\0';
    *cursor = nl + 1;
  } else {
    *cursor = line + strlen(line);
  }
  return line;
}

static int cmd_create(int argc, char **argv) {
  const char *spec_path = NULL;
  const char *output_path = NULL;
  for (int i = 0; i < argc; i++) {
    if (strcmp(argv[i], "--spec") == 0 && i + 1 < argc) spec_path = argv[++i];
    else if (strcmp(argv[i], "--output") == 0 && i + 1 < argc) output_path = argv[++i];
  }
  if (!spec_path || !output_path) return 2;

  size_t spec_len = 0;
  char *spec_text = read_entire_file(spec_path, &spec_len);
  if (!spec_text) return 2;

  struct archive *a = archive_write_new();
  if (!a) { free(spec_text); return 2; }
  struct archive_entry *entry = NULL;
  uint8_t *payload = NULL;
  size_t payload_len = 0;
  int opened = 0;

  char *cursor = spec_text;
  char *line = NULL;
  while ((line = next_line(&cursor)) != NULL) {
    if (line[0] == '\0') continue;
    char *tab = strchr(line, '\t');
    if (!tab) continue;
    *tab = '\0';
    const char *key = line;
    const char *val = tab + 1;

    if (strcmp(key, "format") == 0) {
      if (archive_write_set_format_by_name(a, val) != ARCHIVE_OK) goto fail;
    } else if (strcmp(key, "filter") == 0) {
      if (strcmp(val, "none") != 0 && archive_write_add_filter_by_name(a, val) != ARCHIVE_OK) goto fail;
    } else if (strcmp(key, "option") == 0) {
      if (archive_write_set_options(a, val) != ARCHIVE_OK) goto fail;
    } else if (strcmp(key, "passphrase") == 0) {
      if (archive_write_set_passphrase(a, val) != ARCHIVE_OK) goto fail;
    } else if (strcmp(key, "bytes_per_block") == 0) {
      archive_write_set_bytes_per_block(a, (int)strtol(val, NULL, 10));
    } else if (strcmp(key, "bytes_in_last_block") == 0) {
      archive_write_set_bytes_in_last_block(a, (int)strtol(val, NULL, 10));
    } else if (strcmp(key, "entry") == 0) {
      if (!opened) {
        if (archive_write_open_filename(a, output_path) != ARCHIVE_OK) goto fail;
        opened = 1;
      }
      entry = archive_entry_new();
      if (!entry) goto fail;
      if (!archive_entry_update_pathname_utf8(entry, val)) archive_entry_set_pathname(entry, val);
      archive_entry_set_filetype(entry, AE_IFREG);
      archive_entry_set_perm(entry, 0644);
      free(payload);
      payload = NULL;
      payload_len = 0;
    } else if (entry) {
      if (strcmp(key, "filetype") == 0) archive_entry_set_filetype(entry, parse_filetype(val));
      else if (strcmp(key, "mode") == 0) archive_entry_set_perm(entry, (mode_t)strtol(val, NULL, 8));
      else if (strcmp(key, "uid") == 0) archive_entry_set_uid(entry, strtoll(val, NULL, 10));
      else if (strcmp(key, "gid") == 0) archive_entry_set_gid(entry, strtoll(val, NULL, 10));
      else if (strcmp(key, "uname") == 0) archive_entry_set_uname(entry, val);
      else if (strcmp(key, "gname") == 0) archive_entry_set_gname(entry, val);
      else if (strcmp(key, "ino") == 0) archive_entry_set_ino64(entry, strtoll(val, NULL, 10));
      else if (strcmp(key, "nlink") == 0) archive_entry_set_nlink(entry, (unsigned int)strtoul(val, NULL, 10));
      else if (strcmp(key, "dev") == 0) archive_entry_set_dev(entry, (dev_t)strtoull(val, NULL, 10));
      else if (strcmp(key, "mtime") == 0) {
        long long sec = 0;
        long nsec = 0;
        sscanf(val, "%lld:%ld", &sec, &nsec);
        archive_entry_set_mtime(entry, (time_t)sec, nsec);
      } else if (strcmp(key, "atime") == 0) {
        long long sec = 0;
        long nsec = 0;
        sscanf(val, "%lld:%ld", &sec, &nsec);
        archive_entry_set_atime(entry, (time_t)sec, nsec);
      } else if (strcmp(key, "ctime") == 0) {
        long long sec = 0;
        long nsec = 0;
        sscanf(val, "%lld:%ld", &sec, &nsec);
        archive_entry_set_ctime(entry, (time_t)sec, nsec);
      } else if (strcmp(key, "symlink") == 0) {
        if (!archive_entry_update_symlink_utf8(entry, val)) archive_entry_set_symlink(entry, val);
      } else if (strcmp(key, "hardlink") == 0) {
        if (!archive_entry_update_hardlink_utf8(entry, val)) archive_entry_set_hardlink(entry, val);
      } else if (strcmp(key, "rdev") == 0) {
        unsigned int maj = 0, min = 0;
        sscanf(val, "%u:%u", &maj, &min);
        archive_entry_set_rdevmajor(entry, maj);
        archive_entry_set_rdevminor(entry, min);
      } else if (strcmp(key, "size") == 0) {
        archive_entry_set_size(entry, strtoll(val, NULL, 10));
      } else if (strcmp(key, "fflags") == 0) {
        archive_entry_copy_fflags_text(entry, val);
      } else if (strcmp(key, "acl") == 0) {
        archive_entry_acl_from_text(entry, val, ARCHIVE_ENTRY_ACL_TYPE_ACCESS);
      } else if (strcmp(key, "acl_default") == 0) {
        archive_entry_acl_from_text(entry, val, ARCHIVE_ENTRY_ACL_TYPE_DEFAULT);
      } else if (strcmp(key, "xattr") == 0) {
        char *eq = strchr((char *)val, '=');
        if (eq) {
          *eq = '\0';
          size_t xlen = 0;
          uint8_t *xbytes = decode_hex(eq + 1, &xlen);
          if (xbytes) {
            archive_entry_xattr_add_entry(entry, val, xbytes, xlen);
            free(xbytes);
          }
        }
      } else if (strcmp(key, "sparse") == 0) {
        long long soff = 0, slen = 0;
        sscanf(val, "%lld:%lld", &soff, &slen);
        archive_entry_sparse_add_entry(entry, soff, slen);
      } else if (strcmp(key, "data_b64") == 0) {
        free(payload);
        payload = decode_base64(val, &payload_len);
        if (!archive_entry_size_is_set(entry)) archive_entry_set_size(entry, (la_int64_t)payload_len);
      } else if (strcmp(key, "commit") == 0) {
        if (!archive_entry_size_is_set(entry) && archive_entry_filetype(entry) != AE_IFREG) {
          archive_entry_set_size(entry, 0);
        }
        int hrc = archive_write_header(a, entry);
        if (hrc < ARCHIVE_WARN) goto fail;
        if (payload && payload_len > 0) {
          la_ssize_t written = archive_write_data(a, payload, payload_len);
          if (written < 0 || (size_t)written != payload_len) goto fail;
        }
        archive_entry_free(entry);
        entry = NULL;
        free(payload);
        payload = NULL;
        payload_len = 0;
      }
    }
  }
  if (!opened) {
    if (archive_write_open_filename(a, output_path) != ARCHIVE_OK) goto fail;
  }
  if (archive_write_close(a) < ARCHIVE_WARN) goto fail;
  archive_write_free(a);
  free(payload);
  free(spec_text);
  fputs("{\"status\":\"ok\"}\n", stdout);
  return 0;

fail:
  fprintf(stderr, "create failed: %s\n", archive_error_string(a) ? archive_error_string(a) : "unknown error");
  if (entry) archive_entry_free(entry);
  free(payload);
  archive_write_free(a);
  free(spec_text);
  return 1;
}

static int cmd_match(int argc, char **argv) {
  const char *spec_path = NULL;
  const char *input_path = NULL;
  for (int i = 0; i < argc; i++) {
    if (strcmp(argv[i], "--spec") == 0 && i + 1 < argc) spec_path = argv[++i];
    else if (strcmp(argv[i], "--input") == 0 && i + 1 < argc) input_path = argv[++i];
  }
  if (!spec_path || !input_path) return 2;

  size_t spec_len = 0;
  char *spec_text = read_entire_file(spec_path, &spec_len);
  if (!spec_text) return 2;

  struct archive *matcher = archive_match_new();
  struct archive *reader = archive_read_new();
  if (!matcher || !reader) {
    if (matcher) archive_match_free(matcher);
    if (reader) archive_read_free(reader);
    free(spec_text);
    return 2;
  }
  archive_read_support_filter_all(reader);
  archive_read_support_format_all(reader);

  char *cursor = spec_text;
  char *line = NULL;
  while ((line = next_line(&cursor)) != NULL) {
    if (line[0] == '\0') continue;
    char *tab = strchr(line, '\t');
    if (!tab) continue;
    *tab = '\0';
    const char *key = line;
    const char *val = tab + 1;
    if (strcmp(key, "include_pattern") == 0) archive_match_include_pattern(matcher, val);
    else if (strcmp(key, "exclude_pattern") == 0) archive_match_exclude_pattern(matcher, val);
    else if (strcmp(key, "include_mtime_newer") == 0) archive_match_include_time(matcher, ARCHIVE_MATCH_MTIME | ARCHIVE_MATCH_NEWER, (time_t)strtoll(val, NULL, 10), 0);
    else if (strcmp(key, "include_mtime_older") == 0) archive_match_include_time(matcher, ARCHIVE_MATCH_MTIME | ARCHIVE_MATCH_OLDER, (time_t)strtoll(val, NULL, 10), 0);
    else if (strcmp(key, "include_uid") == 0) archive_match_include_uid(matcher, strtoll(val, NULL, 10));
    else if (strcmp(key, "include_gid") == 0) archive_match_include_gid(matcher, strtoll(val, NULL, 10));
    else if (strcmp(key, "include_uname") == 0) archive_match_include_uname(matcher, val);
    else if (strcmp(key, "include_gname") == 0) archive_match_include_gname(matcher, val);
  }

  if (archive_read_open_filename(reader, input_path, 16384) < ARCHIVE_WARN) {
    archive_match_free(matcher);
    archive_read_free(reader);
    free(spec_text);
    return 1;
  }

  char *matched_buf = NULL;
  size_t matched_len = 0;
  char *excluded_buf = NULL;
  size_t excluded_len = 0;
  FILE *matched_mem = open_memstream(&matched_buf, &matched_len);
  FILE *excluded_mem = open_memstream(&excluded_buf, &excluded_len);
  int mc = 0, ec = 0;
  struct archive_entry *entry = NULL;
  while (1) {
    int rc = archive_read_next_header(reader, &entry);
    if (rc == ARCHIVE_EOF) break;
    if (rc != ARCHIVE_OK && rc != ARCHIVE_WARN) break;
    int ex = archive_match_excluded(matcher, entry);
    if (ex) {
      if (ec++ > 0) fputc(',', excluded_mem);
      fprint_json_string(excluded_mem, entry_utf8_pathname(entry));
    } else {
      if (mc++ > 0) fputc(',', matched_mem);
      fprint_json_string(matched_mem, entry_utf8_pathname(entry));
    }
    archive_read_data_skip(reader);
  }
  fclose(matched_mem);
  fclose(excluded_mem);

  fputs("{\"matched\":[", stdout);
  fwrite(matched_buf, 1, matched_len, stdout);
  fputs("],\"excluded\":[", stdout);
  fwrite(excluded_buf, 1, excluded_len, stdout);
  fputs("],\"unmatched_inclusions\":[", stdout);
  int uc = 0;
  const char *unmatched = NULL;
  while (archive_match_path_unmatched_inclusions_next(matcher, &unmatched) == ARCHIVE_OK) {
    if (uc++ > 0) putchar(',');
    fprint_json_string(stdout, unmatched);
  }
  fputs("]}\n", stdout);

  free(matched_buf);
  free(excluded_buf);
  archive_match_free(matcher);
  archive_read_free(reader);
  free(spec_text);
  return 0;
}

static int parse_extract_flags(const char *csv) {
  if (!csv || !csv[0]) {
    return ARCHIVE_EXTRACT_TIME | ARCHIVE_EXTRACT_PERM | ARCHIVE_EXTRACT_SECURE_NODOTDOT |
           ARCHIVE_EXTRACT_SECURE_SYMLINKS | ARCHIVE_EXTRACT_SECURE_NOABSOLUTEPATHS;
  }
  int flags = 0;
  char *copy = strdup(csv);
  if (!copy) return 0;
  for (char *tok = strtok(copy, ","); tok; tok = strtok(NULL, ",")) {
    if (strcmp(tok, "time") == 0) flags |= ARCHIVE_EXTRACT_TIME;
    else if (strcmp(tok, "perm") == 0) flags |= ARCHIVE_EXTRACT_PERM;
    else if (strcmp(tok, "no_overwrite") == 0) flags |= ARCHIVE_EXTRACT_NO_OVERWRITE;
    else if (strcmp(tok, "unlink") == 0) flags |= ARCHIVE_EXTRACT_UNLINK;
    else if (strcmp(tok, "no_overwrite_newer") == 0) flags |= ARCHIVE_EXTRACT_NO_OVERWRITE_NEWER;
    else if (strcmp(tok, "owner") == 0) flags |= ARCHIVE_EXTRACT_OWNER;
    else if (strcmp(tok, "xattr") == 0) flags |= ARCHIVE_EXTRACT_XATTR;
    else if (strcmp(tok, "fflags") == 0) flags |= ARCHIVE_EXTRACT_FFLAGS;
    else if (strcmp(tok, "acl") == 0) flags |= ARCHIVE_EXTRACT_ACL;
    else if (strcmp(tok, "secure_symlinks") == 0) flags |= ARCHIVE_EXTRACT_SECURE_SYMLINKS;
    else if (strcmp(tok, "secure_nodotdot") == 0) flags |= ARCHIVE_EXTRACT_SECURE_NODOTDOT;
    else if (strcmp(tok, "secure_noabsolutepaths") == 0) flags |= ARCHIVE_EXTRACT_SECURE_NOABSOLUTEPATHS;
    else if (strcmp(tok, "sparse") == 0) flags |= ARCHIVE_EXTRACT_SPARSE;
  }
  free(copy);
  return flags;
}

static int cmd_extract(int argc, char **argv) {
  const char *input_path = NULL;
  const char *dest_dir = NULL;
  const char *flags_csv = NULL;
  const char *passphrases[16];
  int passphrase_count = 0;
  for (int i = 0; i < argc; i++) {
    if (strcmp(argv[i], "--input") == 0 && i + 1 < argc) input_path = argv[++i];
    else if (strcmp(argv[i], "--dest") == 0 && i + 1 < argc) dest_dir = argv[++i];
    else if (strcmp(argv[i], "--flags") == 0 && i + 1 < argc) flags_csv = argv[++i];
    else if (strcmp(argv[i], "--passphrase") == 0 && i + 1 < argc) {
      if (passphrase_count < 16) passphrases[passphrase_count++] = argv[++i];
    }
  }
  if (!input_path || !dest_dir) return 2;

  struct archive *a = archive_read_new();
  struct archive *ext = archive_write_disk_new();
  if (!a || !ext) return 2;
  archive_read_support_filter_all(a);
  archive_read_support_format_all(a);
  for (int i = 0; i < passphrase_count; i++) archive_read_add_passphrase(a, passphrases[i]);
  archive_write_disk_set_options(ext, parse_extract_flags(flags_csv));
  archive_write_disk_set_standard_lookup(ext);

  if (archive_read_open_filename(a, input_path, 16384) < ARCHIVE_WARN) {
    fputs("{\"status\":\"error\",\"extracted\":0,\"warning_count\":0,\"warnings\":[],\"errors\":[", stdout);
    fprint_json_string(stdout, archive_error_string(a));
    fputs("]}\n", stdout);
    archive_read_free(a);
    archive_write_free(ext);
    return 1;
  }

  int extracted = 0;
  int had_error = 0;
  char *err_buf = NULL;
  size_t err_len = 0;
  FILE *err_mem = open_memstream(&err_buf, &err_len);
  int err_count = 0;
  char *warn_buf = NULL;
  size_t warn_len = 0;
  FILE *warn_mem = open_memstream(&warn_buf, &warn_len);
  int warn_count = 0;

  char cwd_before[4096];
  if (!getcwd(cwd_before, sizeof(cwd_before))) cwd_before[0] = '\0';
  if (chdir(dest_dir) != 0) {
    fclose(err_mem);
    fclose(warn_mem);
    free(err_buf);
    free(warn_buf);
    archive_read_free(a);
    archive_write_free(ext);
    return 2;
  }

  struct archive_entry *entry = NULL;
  while (1) {
    int rc = archive_read_next_header(a, &entry);
    if (rc == ARCHIVE_EOF) break;
    if (rc == ARCHIVE_WARN) record_warning(warn_mem, &warn_count, a);
    else if (rc != ARCHIVE_OK) {
      had_error = 1;
      if (err_count++ > 0) fputc(',', err_mem);
      fprint_json_string(err_mem, archive_error_string(a));
      break;
    }
    int wrc = archive_write_header(ext, entry);
    if (wrc == ARCHIVE_WARN) {
      record_warning(warn_mem, &warn_count, ext);
    } else if (wrc < ARCHIVE_WARN) {
      had_error = 1;
      if (err_count++ > 0) fputc(',', err_mem);
      fprint_json_string(err_mem, archive_error_string(ext));
      archive_read_data_skip(a);
      continue;
    }
    const void *buff = NULL;
    size_t size = 0;
    la_int64_t offset = 0;
    int entry_failed = 0;
    while (1) {
      int drc = archive_read_data_block(a, &buff, &size, &offset);
      if (drc == ARCHIVE_EOF) break;
      if (drc == ARCHIVE_WARN) record_warning(warn_mem, &warn_count, a);
      else if (drc != ARCHIVE_OK) {
        had_error = 1;
        entry_failed = 1;
        if (err_count++ > 0) fputc(',', err_mem);
        fprint_json_string(err_mem, archive_error_string(a));
        break;
      }
      int wdrc = archive_write_data_block(ext, buff, size, offset);
      if (wdrc == ARCHIVE_WARN) {
        record_warning(warn_mem, &warn_count, ext);
      } else if (wdrc < ARCHIVE_WARN) {
        had_error = 1;
        entry_failed = 1;
        if (err_count++ > 0) fputc(',', err_mem);
        fprint_json_string(err_mem, archive_error_string(ext));
        break;
      }
    }
    int frc = archive_write_finish_entry(ext);
    if (frc == ARCHIVE_WARN) {
      record_warning(warn_mem, &warn_count, ext);
      if (!entry_failed) extracted++;
    } else if (frc < ARCHIVE_WARN) {
      had_error = 1;
      if (err_count++ > 0) fputc(',', err_mem);
      fprint_json_string(err_mem, archive_error_string(ext));
    } else if (!entry_failed) {
      extracted++;
    }
  }

  if (archive_write_close(ext) < ARCHIVE_WARN) {
    had_error = 1;
    if (err_count++ > 0) fputc(',', err_mem);
    fprint_json_string(err_mem, archive_error_string(ext));
  }

  if (cwd_before[0] != '\0') (void)chdir(cwd_before);
  fclose(err_mem);
  fclose(warn_mem);
  fputs("{\"status\":", stdout);
  fprint_json_string(stdout, had_error ? "error" : "ok");
  printf(",\"extracted\":%d,\"warning_count\":%d,\"warnings\":[", extracted, warn_count);
  fwrite(warn_buf, 1, warn_len, stdout);
  fputs("],\"errors\":[", stdout);
  fwrite(err_buf, 1, err_len, stdout);
  fputs("]}\n", stdout);
  free(err_buf);
  free(warn_buf);
  archive_read_free(a);
  archive_write_free(ext);
  return had_error ? 1 : 0;
}

static int parse_format_code(const char *name) {
  if (!name) return ARCHIVE_FORMAT_TAR_PAX_INTERCHANGE;
  if (strcmp(name, "tar") == 0 || strcmp(name, "pax") == 0) return ARCHIVE_FORMAT_TAR_PAX_INTERCHANGE;
  if (strcmp(name, "newc") == 0 || strcmp(name, "cpio_newc") == 0) return ARCHIVE_FORMAT_CPIO_SVR4_NOCRC;
  if (strcmp(name, "odc") == 0) return ARCHIVE_FORMAT_CPIO_POSIX;
  return ARCHIVE_FORMAT_TAR_PAX_INTERCHANGE;
}

static void emit_link_entry(FILE *out, struct archive_entry *entry, int *count) {
  if (!entry) return;
  if ((*count)++ > 0) fputc(',', out);
  fputs("{\"pathname\":", out);
  fprint_json_string(out, entry_utf8_pathname(entry));
  fputs(",\"hardlink\":", out);
  fprint_json_string(out, entry_utf8_hardlink(entry));
  fprintf(out, ",\"size\":%lld,\"nlink\":%u}", (long long)archive_entry_size(entry), archive_entry_nlink(entry));
}

static int cmd_linkresolver(int argc, char **argv) {
  const char *format = "tar";
  const char *spec_path = NULL;
  for (int i = 0; i < argc; i++) {
    if (strcmp(argv[i], "--format") == 0 && i + 1 < argc) format = argv[++i];
    else if (strcmp(argv[i], "--spec") == 0 && i + 1 < argc) spec_path = argv[++i];
  }
  if (!spec_path) return 2;

  size_t spec_len = 0;
  char *spec_text = read_entire_file(spec_path, &spec_len);
  if (!spec_text) return 2;

  struct archive_entry_linkresolver *resolver = archive_entry_linkresolver_new();
  if (!resolver) { free(spec_text); return 2; }
  archive_entry_linkresolver_set_strategy(resolver, parse_format_code(format));

  fputs("{\"entries\":[", stdout);
  int count = 0;
  char *cursor = spec_text;
  char *line = NULL;
  while ((line = next_line(&cursor)) != NULL) {
    if (line[0] == '\0') continue;
    char *p1 = strchr(line, '\t');
    if (!p1) continue;
    *p1++ = '\0';
    char *p2 = strchr(p1, '\t');
    if (!p2) continue;
    *p2++ = '\0';
    char *p3 = strchr(p2, '\t');
    if (!p3) continue;
    *p3++ = '\0';
    char *p4 = strchr(p3, '\t');
    if (!p4) continue;
    *p4++ = '\0';

    struct archive_entry *entry = archive_entry_new();
    archive_entry_set_pathname(entry, line);
    archive_entry_set_filetype(entry, AE_IFREG);
    archive_entry_set_dev(entry, (dev_t)strtoull(p1, NULL, 10));
    archive_entry_set_ino64(entry, strtoll(p2, NULL, 10));
    archive_entry_set_nlink(entry, (unsigned int)strtoul(p3, NULL, 10));
    archive_entry_set_size(entry, strtoll(p4, NULL, 10));

    struct archive_entry *sparse = NULL;
    archive_entry_linkify(resolver, &entry, &sparse);
    emit_link_entry(stdout, entry, &count);
    emit_link_entry(stdout, sparse, &count);
    if (entry) archive_entry_free(entry);
    if (sparse) archive_entry_free(sparse);
  }
  while (1) {
    struct archive_entry *entry = NULL;
    struct archive_entry *sparse = NULL;
    archive_entry_linkify(resolver, &entry, &sparse);
    if (!entry && !sparse) break;
    emit_link_entry(stdout, entry, &count);
    emit_link_entry(stdout, sparse, &count);
    if (entry) archive_entry_free(entry);
    if (sparse) archive_entry_free(sparse);
  }
  fputs("]}\n", stdout);
  archive_entry_linkresolver_free(resolver);
  free(spec_text);
  return 0;
}

static int cmd_read_disk(int argc, char **argv) {
  const char *root_path = NULL;
  int logical = 0;
  for (int i = 0; i < argc; i++) {
    if (strcmp(argv[i], "--path") == 0 && i + 1 < argc) root_path = argv[++i];
    else if (strcmp(argv[i], "--logical") == 0) logical = 1;
    else if (strcmp(argv[i], "--physical") == 0) logical = 0;
  }
  if (!root_path) return 2;

  char cwd_before[4096];
  if (!getcwd(cwd_before, sizeof(cwd_before))) cwd_before[0] = '\0';
  if (chdir(root_path) != 0) return 2;

  struct archive *disk = archive_read_disk_new();
  if (!disk) {
    if (cwd_before[0]) (void)chdir(cwd_before);
    return 2;
  }
  archive_read_disk_set_standard_lookup(disk);
  if (logical) archive_read_disk_set_symlink_logical(disk);
  else archive_read_disk_set_symlink_physical(disk);
  if (archive_read_disk_open(disk, ".") != ARCHIVE_OK) {
    archive_read_free(disk);
    if (cwd_before[0]) (void)chdir(cwd_before);
    return 1;
  }

  fputs("{\"entries\":[", stdout);
  int count = 0;
  struct archive_entry *entry = archive_entry_new();
  while (1) {
    archive_entry_clear(entry);
    int rc = archive_read_next_header2(disk, entry);
    if (rc == ARCHIVE_EOF) break;
    if (rc < ARCHIVE_WARN) break;
    archive_read_disk_descend(disk);
    if (count++ > 0) putchar(',');
    fputs("{\"pathname\":", stdout);
    fprint_json_string(stdout, entry_utf8_pathname(entry));
    fputs(",\"filetype\":", stdout);
    fprint_json_string(stdout, filetype_name(archive_entry_filetype(entry)));
    printf(",\"mode\":%u,\"size\":%lld,\"nlink\":%u,\"uid\":%lld,\"gid\":%lld,\"uname\":",
      (unsigned int)(archive_entry_perm(entry) & 07777u),
      (long long)archive_entry_size(entry),
      archive_entry_nlink(entry),
      (long long)archive_entry_uid(entry),
      (long long)archive_entry_gid(entry));
    fprint_json_string(stdout, archive_entry_uname(entry));
    fputs(",\"gname\":", stdout);
    fprint_json_string(stdout, archive_entry_gname(entry));
    if (archive_entry_mtime_is_set(entry)) {
      printf(",\"mtime\":%lld,\"mtime_nsec\":%ld", (long long)archive_entry_mtime(entry), archive_entry_mtime_nsec(entry));
    } else {
      fputs(",\"mtime\":null,\"mtime_nsec\":0", stdout);
    }
    fputs(",\"symlink\":", stdout);
    fprint_json_string(stdout, entry_utf8_symlink(entry));
    printf(",\"rdevmajor\":%u,\"rdevminor\":%u,\"fflags\":",
      archive_entry_rdevmajor(entry), archive_entry_rdevminor(entry));
    fprint_json_string(stdout, archive_entry_fflags_text(entry));
    fputs(",\"xattrs\":[", stdout);
    int xattr_count = archive_entry_xattr_reset(entry);
    for (int xi = 0; xi < xattr_count; xi++) {
      const char *xname = NULL;
      const void *xval = NULL;
      size_t xlen = 0;
      if (archive_entry_xattr_next(entry, &xname, &xval, &xlen) != ARCHIVE_OK) break;
      if (xi > 0) putchar(',');
      fputs("{\"name\":", stdout);
      fprint_json_string(stdout, xname);
      fputs(",\"hex\":", stdout);
      fprint_hex_string(stdout, (const uint8_t *)xval, xlen);
      putchar('}');
    }
    fputs("],\"sparse\":[", stdout);
    int sparse_count = archive_entry_sparse_reset(entry);
    for (int si = 0; si < sparse_count; si++) {
      la_int64_t soff = 0;
      la_int64_t slen = 0;
      if (archive_entry_sparse_next(entry, &soff, &slen) != ARCHIVE_OK) break;
      if (si > 0) putchar(',');
      printf("{\"offset\":%lld,\"length\":%lld}", (long long)soff, (long long)slen);
    }
    fputs("]}", stdout);
  }
  fputs("]}\n", stdout);
  archive_entry_free(entry);
  archive_read_free(disk);
  if (cwd_before[0]) (void)chdir(cwd_before);
  return 0;
}

int main(int argc, char **argv) {
  if (!setlocale(LC_ALL, "C.UTF-8")) {
    if (!setlocale(LC_ALL, "en_US.UTF-8")) setlocale(LC_ALL, "");
  }
  if (argc < 2) return 2;
  if (strcmp(argv[1], "version") == 0) return cmd_version();
  if (strcmp(argv[1], "inspect") == 0) return cmd_inspect(argc - 2, argv + 2);
  if (strcmp(argv[1], "create") == 0) return cmd_create(argc - 2, argv + 2);
  if (strcmp(argv[1], "match") == 0) return cmd_match(argc - 2, argv + 2);
  if (strcmp(argv[1], "extract") == 0) return cmd_extract(argc - 2, argv + 2);
  if (strcmp(argv[1], "linkresolver") == 0) return cmd_linkresolver(argc - 2, argv + 2);
  if (strcmp(argv[1], "read-disk") == 0) return cmd_read_disk(argc - 2, argv + 2);
  return 2;
}
