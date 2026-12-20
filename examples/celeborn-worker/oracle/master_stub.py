#!/usr/bin/env python3
import base64
import json
import os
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
    sender_port = None
    if sender_flag:
        _, offset = read_utf(data, offset)
        sender_port = struct.unpack('>i', data[offset:offset + 4])[0]
        offset += 4
    receiver_flag = data[offset]
    offset += 1
    if receiver_flag:
        _, offset = read_utf(data, offset)
        offset += 4
    endpoint, offset = read_utf(data, offset)
    return endpoint, sender_port


def message_type_value(tail):
    marker = tail.find(b'\x78\x70')
    while marker >= 0:
        candidate = tail[marker + 2:marker + 6]
        if len(candidate) == 4 and tail[marker + 6:marker + 8] == b'\x75\x72':
            return struct.unpack('>i', candidate)[0]
        marker = tail.find(b'\x78\x70', marker + 1)
    return None


def load_json(path):
    with open(path, 'r', encoding='utf-8') as handle:
        return json.load(handle)


def main():
    config = load_json(sys.argv[1])
    ready_dir = config['readyDir']
    control_path = config['control']
    template_document = load_json(config['templates'])
    sets = template_document['sets']
    listener_specs = config['listeners']
    stopping = threading.Event()
    os.makedirs(ready_dir, exist_ok=True)
    with open(os.path.join(ready_dir, 'started'), 'w', encoding='utf-8') as handle:
        handle.write('started\n')

    def control():
        return load_json(control_path)

    def templates_for(state, master_id):
        set_name = state.get('templateSet', 'default')
        template_set = sets.get(set_name)
        if template_set is None:
            raise ValueError('Unknown template set: %s' % set_name)
        entries = template_set.get(master_id)
        if entries is None:
            raise ValueError('No templates for master: %s' % master_id)
        return entries

    def handle(conn, master_id):
        try:
            while not stopping.is_set():
                frame_type, header, rest = read_frame(conn)
                if frame_type is None:
                    return
                if frame_type != 3:
                    continue
                request_id = rest[0:8]
                endpoint, sender_port = parse_request(rest)
                if endpoint == 'endpoint-verifier':
                    key = 'endpoint-verifier'
                elif endpoint == 'MasterEndpoint':
                    type_value = message_type_value(rest)
                    key = 'MasterEndpoint:%s' % type_value
                else:
                    raise ValueError('Unsupported master endpoint: %s' % endpoint)
                state = control()
                entries = templates_for(state, master_id)
                template_base64 = entries.get(key)
                if template_base64 is None:
                    raise ValueError('No template for %s on master %s in set %s' % (
                        key, master_id, state.get('templateSet', 'default')))
                response = bytearray(base64.b64decode(template_base64))
                if len(response) < 17:
                    raise ValueError('Template %s is shorter than an RPC response' % key)
                response[9:17] = request_id
                conn.sendall(response)
                if key == 'MasterEndpoint:1':
                    worker_id = None
                    for candidate_id, ports in state.get('workers', {}).items():
                        if ports.get('rpc') == sender_port:
                            worker_id = candidate_id
                            break
                    if worker_id is None:
                        raise ValueError('Registration from unknown worker rpc port: %s' % sender_port)
                    phase = state.get('phase', 'start')
                    marker = os.path.join(ready_dir, 'registered.%s.%s' % (phase, worker_id))
                    with open(marker, 'w', encoding='utf-8') as handle:
                        json.dump({
                            'worker': worker_id, 'phase': phase, 'master': master_id,
                            'senderPort': sender_port,
                        }, handle)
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

    def serve(spec):
        listener = socket.socket(fileno=spec['fd'])
        listener.settimeout(0.2)
        try:
            while not stopping.is_set():
                try:
                    conn, _ = listener.accept()
                except socket.timeout:
                    continue
                except OSError:
                    break
                thread = threading.Thread(target=handle, args=(conn, spec['master']), daemon=True)
                thread.start()
        finally:
            try:
                listener.close()
            except Exception:
                pass

    threads = []
    for spec in listener_specs:
        thread = threading.Thread(target=serve, args=(spec,), daemon=True)
        thread.start()
        threads.append(thread)
    for thread in threads:
        thread.join()


if __name__ == '__main__':
    main()
