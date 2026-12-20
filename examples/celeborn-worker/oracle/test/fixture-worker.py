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
        return None
    message_size = struct.unpack('>i', header[0:4])[0]
    frame_type = header[4]
    body_size = struct.unpack('>i', header[5:9])[0]
    rest = read_exact(conn, message_size + body_size)
    if rest is None:
        return None
    return header + rest


def read_http_request(conn):
    data = bytearray()
    while b'\r\n\r\n' not in data:
        chunk = conn.recv(4096)
        if not chunk:
            return None
        data.extend(chunk)
        if len(data) > 65536:
            return None
    split = bytes(data).split(b'\r\n\r\n', 1)
    head = split[0].decode('utf-8')
    lines = head.split('\r\n')
    parts = lines[0].split(' ')
    if len(parts) != 3:
        return None
    headers = {}
    for line in lines[1:]:
        if ':' in line:
            key, value = line.split(':', 1)
            headers[key.strip().lower()] = value.strip()
    length = int(headers.get('content-length', '0'))
    body = bytearray(split[1])
    while len(body) < length:
        chunk = conn.recv(4096)
        if not chunk:
            break
        body.extend(chunk)
    return parts[0], parts[1], bytes(body[:length])


def patch_sender_port(frame, port):
    if len(frame) < 25 or frame[4] != 3:
        return frame
    out = bytearray(frame)
    offset = 9 + 12
    if offset >= len(out) or out[offset] == 0:
        return frame
    offset += 1
    host_length = struct.unpack('>H', out[offset:offset + 2])[0]
    offset += 2 + host_length
    out[offset:offset + 4] = struct.pack('>i', port)
    return bytes(out)


def prometheus_body(metrics):
    lines = []
    for sample in metrics.get('selected', []):
        lines.append('%s%s %s' % (sample['name'], sample['labels'], sample['value']))
    return '\n'.join(lines) + '\n'


def main():
    baseline = os.environ['CELEBORN_FIXTURE_BASELINE']
    mutation = os.environ.get('CELEBORN_FIXTURE_MUTATION', '')
    with open(os.path.join(baseline, 'manifest.json'), encoding='utf-8') as handle:
        manifest = json.load(handle)
    case_id = os.environ.get('CELEBORN_FIXTURE_CASE', 'worker-reduce-push-commit-fetch')
    case = next(item for item in manifest['cases'] if item['id'] == case_id)
    workers = case['topology']['workers']
    worker_id = os.environ.get('CELEBORN_ORACLE_WORKER_ID')
    if worker_id is None:
        if len(workers) != 1:
            raise SystemExit('missing CELEBORN_ORACLE_WORKER_ID for multi-worker case')
        worker_id = workers[0]['id']
    worker = next(item for item in workers if item['id'] == worker_id)
    listener_names = [worker['listeners'][role] for role in ['rpc', 'push', 'fetch', 'replicate', 'http']]
    names = os.environ['LISTEN_FDNAMES'].split(':')
    ports = json.loads(os.environ['CADRE_LOOPBACK_PORTS'])
    storage_root = None
    master_endpoints = []
    arguments = sys.argv[1:]
    if '--properties-file' in arguments:
        properties_file = arguments[arguments.index('--properties-file') + 1]
        with open(properties_file, encoding='utf-8') as handle:
            for line in handle:
                if line.startswith('celeborn.worker.storage.dirs='):
                    storage_root = line.split('=', 1)[1].strip()
                elif line.startswith('celeborn.master.endpoints='):
                    for endpoint in line.split('=', 1)[1].strip().split(','):
                        master_endpoints.append(int(endpoint.rsplit(':', 1)[1]))
    if storage_root is None:
        raise SystemExit('missing storage directory')
    for phase in case['phases']:
        if phase['kind'] == 'storage' and phase['worker'] == worker_id:
            for entry in phase['files']:
                with open(os.path.join(baseline, entry['file']), 'rb') as handle:
                    contents = handle.read()
                if len(contents) != entry['size']:
                    raise SystemExit('baseline storage file size mismatch')
                destination = os.path.join(storage_root, entry['path'])
                os.makedirs(os.path.dirname(destination), exist_ok=True)
                with open(destination, 'wb') as handle:
                    handle.write(contents)

    with open(os.path.join(baseline, 'handshake.json'), encoding='utf-8') as handle:
        handshake = json.load(handle)
    sessions = handshake['cases'].get(case_id, {})
    session = sessions.get(worker_id, [])
    rpc_listener = worker['listeners']['rpc']
    rpc_port = ports[rpc_listener]
    master_listener_port = {}
    endpoint_index = 0
    for master in case['topology']['masters']:
        master_listener_port[master['id']] = master_endpoints[endpoint_index]
        endpoint_index += len(master['listeners'])
    socket_by_master = {}
    if session:
        for event in session:
            master_id = event.get('endpoint', 'master')
            conn = socket_by_master.get(master_id)
            if conn is None:
                conn = socket.create_connection(('127.0.0.1', master_listener_port[master_id]))
                socket_by_master[master_id] = conn
            raw = base64.b64decode(event['bytes'])
            if event['direction'] == 'c2s':
                conn.sendall(patch_sender_port(raw, rpc_port))
            else:
                header = read_exact(conn, 9)
                if header is None:
                    break
                message_size = struct.unpack('>i', header[0:4])[0]
                body_size = struct.unpack('>i', header[5:9])[0]
                if read_exact(conn, message_size + body_size) is None:
                    break

    events = []
    for phase in case['phases']:
        if phase['kind'] != 'transcript':
            continue
        with open(os.path.join(baseline, phase['transcript']), encoding='utf-8') as handle:
            loaded = json.load(handle)
        events.extend(event for event in loaded['events'] if event['endpoint'] in listener_names)
    state = {name: {'events': [event for event in events if event['endpoint'] == name], 'pointer': 0}
             for name in listener_names}
    locks = {name: threading.Lock() for name in listener_names}

    exchanges = []
    metrics_phases = []
    drain_phases = []
    for phase in case['phases']:
        if phase['kind'] == 'http' and phase['worker'] == worker_id:
            exchanges.extend(phase['exchanges'])
        elif phase['kind'] == 'metrics' and phase['worker'] == worker_id:
            metrics_phases.append(phase)
        elif phase['kind'] == 'drain' and phase['worker'] == worker_id:
            drain_phases.append(phase)
    drain_state = {'active': False, 'phase': None}

    def handle(name, conn, lock):
        try:
            while True:
                raw = read_frame(conn)
                if raw is None:
                    return
                if raw[4] == 127:
                    return
                with lock:
                    current = state[name]
                    event = current['events'][current['pointer']]
                    current['pointer'] += 1
                    outgoing = []
                    while current['pointer'] < len(current['events']) and \
                            current['events'][current['pointer']]['direction'] == 's2c':
                        outgoing.append(current['events'][current['pointer']])
                        current['pointer'] += 1
                for item in outgoing:
                    response = bytearray(base64.b64decode(item['bytes']))
                    if mutation == '1' and response[4] == 1 and response[15] != 0xFF:
                        response[15] ^= 0x01
                    elif mutation == '1' and response[4] == 17 and len(response) > 22:
                        response[22] ^= 0x01
                    conn.sendall(response)
        except Exception:
            pass
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def accept(name):
        listener = listeners[name]
        while True:
            try:
                conn, _ = listener.accept()
            except OSError:
                return
            thread = threading.Thread(target=handle, args=(name, conn, locks[name]), daemon=True)
            thread.start()

    def handle_http(conn):
        try:
            request = read_http_request(conn)
            if request is None:
                return
            method, path, body_bytes = request
            body_text = body_bytes.decode('utf-8')
            status = 404
            body = json.dumps({'message': 'HTTP 404 Not Found'})
            exiting = False
            active_drain = drain_state['phase']
            if active_drain is not None and (method, path) == (active_drain['status']['method'], active_drain['status']['path']) \
                    and drain_state['active']:
                status = active_drain['status']['status']
                body = active_drain['status']['body']
                exiting = True
            elif active_drain is not None and (method, path) == (active_drain['request']['method'], active_drain['request']['path']) \
                    and body_text == active_drain['request'].get('requestBody', ''):
                status = active_drain['request']['status']
                body = active_drain['request']['body']
                drain_state['active'] = True
            else:
                matched_metrics = None
                for phase in metrics_phases:
                    if method == 'GET' and path == phase['path']:
                        matched_metrics = phase
                        break
                if matched_metrics is not None:
                    status = matched_metrics.get('status', 200)
                    body = prometheus_body(matched_metrics)
                    if mutation == 'metrics' and matched_metrics.get('selected'):
                        lines = body.splitlines()
                        sample = matched_metrics['selected'][-1]
                        original = '%s%s %s' % (sample['name'], sample['labels'], sample['value'])
                        replacement = '%s%s %s' % (sample['name'], sample['labels'], sample['value'] + 1)
                        lines = [replacement if line == original else line for line in lines]
                        body = '\n'.join(lines) + '\n'
                else:
                    for exchange in exchanges:
                        if exchange['method'] == method and exchange['path'] == path:
                            status = exchange['status']
                            body = exchange['body']
                            if mutation == 'http' and body:
                                index = len(body) // 2
                                body = body[:index] + chr(ord(body[index]) ^ 1) + body[index + 1:]
                            break
            encoded = body.encode('utf-8')
            reason = 'OK' if status == 200 else 'Not Found'
            response = (
                'HTTP/1.1 %d %s\r\nContent-Type: text/plain\r\nContent-Length: %d\r\n'
                'Connection: close\r\n\r\n' % (status, reason, len(encoded))
            ).encode('ascii') + encoded
            conn.sendall(response)
            if exiting:
                exit_code = drain_state['phase']['exit']['exitCode']
                if mutation == 'drain' and exit_code is not None:
                    exit_code += 1
                threading.Timer(0.05, lambda: os._exit(exit_code or 0)).start()
        except Exception:
            pass
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def accept_http(listener):
        while True:
            try:
                conn, _ = listener.accept()
            except OSError:
                return
            thread = threading.Thread(target=handle_http, args=(conn,), daemon=True)
            thread.start()

    listeners = {}
    for index, name in enumerate(names):
        sock = socket.socket(fileno=3 + index)
        listeners[name] = sock
    for phase in drain_phases:
        if drain_state['phase'] is None:
            drain_state['phase'] = phase
    for name in names:
        if name == worker['listeners']['http']:
            thread = threading.Thread(target=accept_http, args=(listeners[name],), daemon=True)
        else:
            thread = threading.Thread(target=accept, args=(name,), daemon=True)
        thread.start()
    while True:
        threading.Event().wait(3600)


if __name__ == '__main__':
    main()
