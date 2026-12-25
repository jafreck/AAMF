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
    magic = tail.find(b'\xac\xed\x00\x05')
    if magic < 0:
        return None
    marker = tail.find(b'\x78\x70', magic + 4)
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
    state_lock = threading.Lock()
    registered = set()
    active_connections = {}
    listeners = {}
    disabled = set()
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

    def worker_for(state, sender_port):
        for candidate_id, ports in state.get('workers', {}).items():
            if sender_port in ports.values():
                return candidate_id
        return None

    def select_template(entry, is_registered):
        if isinstance(entry, list):
            if len(entry) == 1:
                return entry[0]
            return entry[-1] if is_registered else entry[0]
        if isinstance(entry, dict):
            state = 'registered' if is_registered else 'unregistered'
            if state in entry:
                return entry[state]
            if len(entry) == 1:
                return next(iter(entry.values()))
            raise ValueError('No template variant for registered=%s' % is_registered)
        return entry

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
                elif endpoint in ('MasterEndpoint', 'MasterInternalEndpoint'):
                    type_value = message_type_value(rest)
                    key = '%s:%s' % (endpoint, type_value)
                else:
                    raise ValueError('Unsupported master endpoint: %s' % endpoint)
                state = control()
                entries = templates_for(state, master_id)
                entry = entries.get(key)
                if entry is None:
                    raise ValueError('No template for %s on master %s in set %s' % (
                        key, master_id, state.get('templateSet', 'default')))
                worker_id = worker_for(state, sender_port)
                is_registration = key in ('MasterEndpoint:1', 'MasterInternalEndpoint:1')
                if is_registration and worker_id is None:
                    raise ValueError('Registration from unknown worker port: %s' % sender_port)
                with state_lock:
                    is_registered = (master_id, worker_id) in registered
                    template_base64 = select_template(entry, is_registered)
                    if is_registration:
                        registered.add((master_id, worker_id))
                response = bytearray(base64.b64decode(template_base64))
                if len(response) < 17:
                    raise ValueError('Template %s is shorter than an RPC response' % key)
                response[9:17] = request_id
                conn.sendall(response)
                if is_registration:
                    phase = state.get('phase', 'start')
                    marker = os.path.join(ready_dir, 'registered.%s.%s' % (phase, worker_id))
                    temporary = marker + '.tmp'
                    with open(temporary, 'w', encoding='utf-8') as handle:
                        json.dump({
                            'worker': worker_id, 'phase': phase, 'master': master_id,
                            'senderPort': sender_port,
                        }, handle)
                    os.replace(temporary, marker)
        except Exception as error:
            try:
                sys.stderr.write('master-stub connection failed: %s\n' % error)
                sys.stderr.flush()
            except Exception:
                pass
        finally:
            with state_lock:
                connections = active_connections.get(master_id)
                if connections is not None:
                    try:
                        connections.remove(conn)
                    except ValueError:
                        pass
            try:
                conn.close()
            except Exception:
                pass

    def serve(spec):
        master_id = spec['master']
        listener = socket.socket(fileno=spec['fd'])
        listener.settimeout(0.2)
        with state_lock:
            listeners[master_id] = listener
        try:
            while not stopping.is_set():
                try:
                    conn, _ = listener.accept()
                except socket.timeout:
                    continue
                except OSError:
                    break
                with state_lock:
                    is_disabled = master_id in disabled
                    if not is_disabled:
                        active_connections.setdefault(master_id, []).append(conn)
                if is_disabled:
                    try:
                        conn.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack('ii', 1, 0))
                    except OSError:
                        pass
                    try:
                        conn.close()
                    except Exception:
                        pass
                    continue
                thread = threading.Thread(target=handle, args=(conn, master_id), daemon=True)
                thread.start()
        finally:
            try:
                listener.close()
            except Exception:
                pass

    def monitor():
        while not stopping.is_set():
            try:
                state = control()
                disabled_masters = state.get('disabledMasters', [])
            except Exception:
                disabled_masters = []
            with state_lock:
                for master_id in disabled_masters:
                    if master_id in disabled:
                        continue
                    disabled.add(master_id)
                    for conn in list(active_connections.get(master_id, [])):
                        try:
                            conn.close()
                        except Exception:
                            pass
            stopping.wait(0.05)

    threads = []
    for spec in listener_specs:
        thread = threading.Thread(target=serve, args=(spec,), daemon=True)
        thread.start()
        threads.append(thread)
    monitor_thread = threading.Thread(target=monitor, daemon=True)
    monitor_thread.start()
    for thread in threads:
        thread.join()


if __name__ == '__main__':
    main()
