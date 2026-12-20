import base64
import json
import socket
import struct
import sys
import threading


def read_exact(conn, length):
    data = bytearray()
    while len(data) < length:
        chunk = conn.recv(length - len(data))
        if not chunk:
            return None
        data.extend(chunk)
    return bytes(data)


def read_frame(conn):
    header = read_exact(conn, 9)
    if header is None:
        return None, None, None
    message_size = struct.unpack('>i', header[0:4])[0]
    frame_type = header[4]
    body_size = struct.unpack('>i', header[5:9])[0]
    rest = read_exact(conn, message_size + body_size)
    if rest is None:
        return None, None, None
    return frame_type, header, rest


def read_utf(data, offset):
    length = struct.unpack('>H', data[offset:offset + 2])[0]
    start = offset + 2
    return data[start:start + length].decode('utf-8'), start + length


def parse_request(data):
    offset = 12
    sender_flag = data[offset]
    offset += 1
    if sender_flag:
        _, offset = read_utf(data, offset)
        offset += 4
    receiver_flag = data[offset]
    offset += 1
    if receiver_flag:
        _, offset = read_utf(data, offset)
        offset += 4
    endpoint, offset = read_utf(data, offset)
    return endpoint


def message_type_value(tail):
    marker = tail.find(b'\x78\x70')
    while marker >= 0:
        candidate = tail[marker + 2:marker + 6]
        if len(candidate) == 4 and tail[marker + 6:marker + 8] == b'\x75\x72':
            return struct.unpack('>i', candidate)[0]
        marker = tail.find(b'\x78\x70', marker + 1)
    return None


def main():
    fd = int(sys.argv[1])
    templates_path = sys.argv[2]
    ready_path = sys.argv[3]
    with open(templates_path, 'r', encoding='utf-8') as handle:
        templates = json.load(handle)
    by_key = {entry['key']: base64.b64decode(entry['frame']) for entry in templates}
    listener = socket.socket(fileno=fd)
    listener.settimeout(0.2)
    stopping = threading.Event()
    with open(ready_path + '.started', 'w', encoding='utf-8') as handle:
        handle.write('started\n')

    def handle(conn):
        try:
            while not stopping.is_set():
                frame_type, header, rest = read_frame(conn)
                if frame_type is None:
                    return
                if frame_type != 3:
                    continue
                request_id = rest[0:8]
                endpoint = parse_request(rest)
                if endpoint == 'endpoint-verifier':
                    key = 'endpoint-verifier'
                elif endpoint == 'MasterEndpoint':
                    type_value = message_type_value(rest)
                    key = 'MasterEndpoint:%s' % type_value
                else:
                    continue
                template = by_key.get(key) or by_key.get('MasterEndpoint:1')
                if template is None:
                    continue
                response = bytearray(template)
                response[9:17] = request_id
                conn.sendall(response)
                if key == 'MasterEndpoint:1':
                    with open(ready_path, 'w', encoding='utf-8') as handle:
                        handle.write('registered\n')
        except Exception as error:
            try:
                sys.stderr.write('master-stub connection failed: %s\n' % error)
                sys.stderr.flush()
            except Exception:
                pass
        finally:
            try:
                conn.close()
            except Exception:
                pass

    try:
        while not stopping.is_set():
            try:
                conn, _ = listener.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            thread = threading.Thread(target=handle, args=(conn,), daemon=True)
            thread.start()
    finally:
        try:
            listener.close()
        except Exception:
            pass


if __name__ == '__main__':
    main()
