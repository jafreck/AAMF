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
    line = bytes(data).split(b'\r\n', 1)[0].decode('utf-8')
    parts = line.split(' ')
    if len(parts) != 3:
        return None
    return parts[0], parts[1]


def prometheus_body(metrics):
    lines = []
    for sample in metrics.get('selected', []):
        lines.append('%s%s %s' % (sample['name'], sample['labels'], sample['value']))
    return '\n'.join(lines) + '\n'


def main():
    baseline = os.environ['CELEBORN_FIXTURE_BASELINE']
    mutation = os.environ.get('CELEBORN_FIXTURE_MUTATION', '')
    mutate = mutation == '1'
    names = os.environ['LISTEN_FDNAMES'].split(':')
    ports = json.loads(os.environ['CADRE_LOOPBACK_PORTS'])
    with open(os.path.join(baseline, 'manifest.json'), encoding='utf-8') as handle:
        manifest = json.load(handle)
    case_id = os.environ.get('CELEBORN_FIXTURE_CASE', 'worker-reduce-push-commit-fetch')
    case = next(item for item in manifest['cases'] if item['id'] == case_id)
    base = case
    if case.get('kind') in ('rest', 'metrics'):
        base = next(item for item in manifest['cases'] if item['id'] == case['base'])
    with open(os.path.join(baseline, base['transcript']), encoding='utf-8') as handle:
        loaded = json.load(handle)
    events = loaded['events']
    with open(os.path.join(baseline, 'handshake.json'), encoding='utf-8') as handle:
        handshake = json.load(handle)['events']
    storage_root = None
    arguments = sys.argv[1:]
    if '--properties-file' in arguments:
        properties_file = arguments[arguments.index('--properties-file') + 1]
        with open(properties_file, encoding='utf-8') as handle:
            for line in handle:
                if line.startswith('celeborn.worker.storage.dirs='):
                    storage_root = line.split('=', 1)[1].strip()
    if storage_root is None:
        raise SystemExit('missing storage directory')
    for entry in base['storageFiles']:
        with open(os.path.join(baseline, entry['file']), 'rb') as handle:
            contents = handle.read()
        destination = os.path.join(storage_root, entry['path'])
        os.makedirs(os.path.dirname(destination), exist_ok=True)
        with open(destination, 'wb') as handle:
            handle.write(contents)

    # Register with the oracle master using the captured handshake exchange.
    master = socket.create_connection(('127.0.0.1', ports['master-rpc']))
    for event in handshake:
        raw = base64.b64decode(event['bytes'])
        if event['direction'] == 'c2s':
            master.sendall(raw)
        else:
            header = read_exact(master, 9)
            if header is None:
                break
            rest = read_exact(master, struct.unpack('>i', header[0:4])[0] + struct.unpack('>i', header[5:9])[0])
            if rest is None:
                break

    listeners = {}
    for index, name in enumerate(names):
        sock = socket.socket(fileno=3 + index)
        listeners[name] = sock

    state = {name: {'events': [event for event in events if event['endpoint'] == name], 'pointer': 0} for name in names}
    locks = {name: threading.Lock() for name in names}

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
                    while current['pointer'] < len(current['events']) and current['events'][current['pointer']]['direction'] == 's2c':
                        outgoing.append(current['events'][current['pointer']])
                        current['pointer'] += 1
                for item in outgoing:
                    response = bytearray(base64.b64decode(item['bytes']))
                    if mutate and response[4] == 1 and response[15] != 0xFF:
                        response[15] ^= 0x01
                    elif mutate and response[4] == 17 and len(response) > 22:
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

    exchanges = case.get('exchanges', [])
    metrics = case.get('metrics')

    def handle_http(conn):
        try:
            request = read_http_request(conn)
            if request is None:
                return
            method, path = request
            status = 404
            body = json.dumps({'message': 'HTTP 404 Not Found'})
            if metrics is not None and method == 'GET' and path == metrics['path']:
                status = metrics.get('status', 200)
                body = prometheus_body(metrics)
                if mutation == 'metrics' and metrics.get('selected'):
                    lines = body.splitlines()
                    sample = metrics['selected'][-1]
                    replacement = '%s%s %s' % (sample['name'], sample['labels'], sample['value'] + 1)
                    original = '%s%s %s' % (sample['name'], sample['labels'], sample['value'])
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

    for name in names:
        if name == 'worker-http':
            thread = threading.Thread(target=accept_http, args=(listeners[name],), daemon=True)
            thread.start()
            continue
        thread = threading.Thread(target=accept, args=(name,), daemon=True)
        thread.start()
    while True:
        threading.Event().wait(3600)


if __name__ == '__main__':
    main()
