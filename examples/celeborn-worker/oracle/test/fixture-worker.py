#!/usr/bin/env python3
import base64
import hashlib
import json
import os
import re
import socket
import ssl
import struct
import sys
import threading
import traceback


def report_error(context, error):
    sys.stderr.write('fixture worker %s failed: %s\n' % (context, error))
    traceback.print_exc()
    sys.stderr.flush()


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


def read_frame_with_type(conn):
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
    listener_names = list(worker['listeners'].values())
    if os.name == 'posix':
        listen_pid = os.environ.get('LISTEN_PID')
        if listen_pid != str(os.getpid()):
            raise SystemExit(f'LISTEN_PID {listen_pid!r} did not match worker pid {os.getpid()}')
    names = os.environ['LISTEN_FDNAMES'].split(':')
    ports = json.loads(os.environ['CADRE_LOOPBACK_PORTS'])
    storage_root = None
    master_endpoints = []
    property_values = {}
    arguments = sys.argv[1:]
    if '--properties-file' in arguments:
        properties_file = arguments[arguments.index('--properties-file') + 1]
        with open(properties_file, encoding='utf-8') as handle:
            for line in handle:
                line = line.strip()
                if '=' not in line or line.startswith('#'):
                    continue
                key, value = line.split('=', 1)
                property_values[key] = value
                if key == 'celeborn.worker.storage.dirs':
                    storage_root = value.strip()
                elif key == 'celeborn.master.endpoints':
                    for endpoint in value.strip().split(','):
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
    ssl_contexts = {}
    for role in ['rpc', 'push', 'fetch', 'replicate']:
        listener_name = worker['listeners'].get(role)
        if listener_name is None:
            continue
        if property_values.get('celeborn.ssl.%s.enabled' % role) != 'true':
            continue
        key_store = property_values.get('celeborn.ssl.%s.keyStore' % role)
        if not key_store:
            continue
        if key_store.endswith('.jks'):
            cert_file = key_store[:-4] + '.pem'
            key_file = key_store[:-4] + '.key.pem'
        else:
            cert_file = key_store
            key_file = property_values.get('celeborn.ssl.%s.keyFile' % role, key_store)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(certfile=cert_file, keyfile=key_file)
        ssl_contexts[listener_name] = context

    sasl_app_id = None
    sasl_secret = None
    for phase in case['phases']:
        if phase.get('kind') == 'semantic' and phase.get('driver') == 'sasl-digest-md5':
            with open(os.path.join(baseline, phase['evidence']), encoding='utf-8') as handle:
                semantic = json.load(handle)
            sasl_app_id = semantic['appId']
            sasl_secret = semantic['secret']
    sasl_listeners = set()
    if property_values.get('celeborn.auth.enabled') == 'true' and \
            property_values.get('celeborn.internal.port.enabled') == 'true':
        for role in ['rpc', 'push', 'fetch']:
            listener_name = worker['listeners'].get(role)
            if listener_name is not None:
                sasl_listeners.add(listener_name)

    def read_varint(data, offset):
        value = 0
        shift = 0
        while True:
            byte = data[offset]
            offset += 1
            value |= (byte & 0x7f) << shift
            if byte & 0x80 == 0:
                return value, offset
            shift += 7

    def parse_proto_fields(data):
        fields = []
        offset = 0
        while offset < len(data):
            tag, offset = read_varint(data, offset)
            field = tag >> 3
            wire = tag & 7
            if wire == 0:
                value, offset = read_varint(data, offset)
                fields.append((field, value))
            elif wire == 2:
                length, offset = read_varint(data, offset)
                fields.append((field, data[offset:offset + length]))
                offset += length
            else:
                return None
        return fields

    def rpc_response(request_id, body):
        rest = request_id + struct.pack('>i', len(body)) + body
        return struct.pack('>i', 12) + bytes([4]) + struct.pack('>i', len(body)) + rest

    def parse_digest_attributes(text):
        attributes = {}
        for match in re.finditer(r'([a-zA-Z-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))', text):
            attributes[match.group(1).lower()] = match.group(2) if match.group(2) is not None else match.group(3)
        return attributes

    def sasl_handshake(conn):
        if sasl_app_id is None:
            return False
        nonce = 'aamfcelebornoraclesaslnonce'
        try:
            frame_type, header, rest = read_frame_with_type(conn)
            if frame_type != 3:
                return False
            request_id = rest[0:8]
            length = struct.unpack('>i', rest[8:12])[0]
            body = rest[12:12 + length]
            if len(body) < 8 or struct.unpack('>i', body[0:4])[0] != 71:
                return False
            payload_length = struct.unpack('>i', body[4:8])[0]
            fields = parse_proto_fields(body[8:8 + payload_length])
            if fields is None:
                return False
            if any(field == 1 for field, _ in fields):
                challenge = ('realm="default",nonce="%s",qop="auth",charset=utf-8,'
                             'algorithm=md5-sess') % nonce
                conn.sendall(rpc_response(request_id, challenge.encode('utf-8')))
                frame_type, header, rest = read_frame_with_type(conn)
                if frame_type != 3:
                    return False
                request_id = rest[0:8]
                length = struct.unpack('>i', rest[8:12])[0]
                body = rest[12:12 + length]
                if len(body) < 8 or struct.unpack('>i', body[0:4])[0] != 71:
                    return False
                payload_length = struct.unpack('>i', body[4:8])[0]
                fields = parse_proto_fields(body[8:8 + payload_length])
                if fields is None:
                    return False
                token = next((value for field, value in fields if field == 3), None)
                if token is None:
                    return False
                attributes = parse_digest_attributes(token.decode('utf-8'))
                username = base64.b64encode(sasl_app_id.encode('utf-8')).decode('ascii')
                password = base64.b64encode(sasl_secret.encode('utf-8')).decode('ascii')
                realm = attributes.get('realm', 'default')
                client_nonce = attributes.get('nonce', '')
                if client_nonce != nonce or realm != 'default':
                    return False
                cnonce = attributes.get('cnonce', '')
                nc = attributes.get('nc', '')
                qop = attributes.get('qop', '')
                digest_uri = attributes.get('digest-uri', '')
                inner = hashlib.md5(('%s:%s:%s' % (username, realm, password)).encode('utf-8')).digest()
                ha1 = hashlib.md5(inner + (':%s:%s' % (client_nonce, cnonce)).encode('utf-8')).digest()
                ha2 = hashlib.md5(('AUTHENTICATE:%s' % digest_uri).encode('utf-8')).digest()
                expected = hashlib.md5(('%s:%s:%s:%s:%s:%s' % (
                    ha1.hex(), client_nonce, nc, cnonce, qop, ha2.hex())).encode('utf-8')).hexdigest()
                valid = attributes.get('response', '').lower() == expected
                if not valid and mutation != 'sasl':
                    return False
                if not valid and mutation == 'sasl':
                    wrong_password = base64.b64encode((sasl_secret + '-wrong').encode('utf-8')).decode('ascii')
                    inner = hashlib.md5(('%s:%s:%s' % (username, realm, wrong_password)).encode('utf-8')).digest()
                    ha1 = hashlib.md5(inner + (':%s:%s' % (client_nonce, cnonce)).encode('utf-8')).digest()
                rspauth_ha2 = hashlib.md5((':%s' % digest_uri).encode('utf-8')).digest()
                rspauth = hashlib.md5(('%s:%s:%s:%s:%s:%s' % (
                    ha1.hex(), client_nonce, nc, cnonce, qop, rspauth_ha2.hex())).encode('utf-8')).hexdigest()
                conn.sendall(rpc_response(request_id, ('rspauth=%s' % rspauth).encode('utf-8')))
                return True
            return False
        except Exception as error:
            report_error('SASL handshake', error)
            return False

    def send_session(events, override_port=None):
        socket_by_master = {}
        try:
            for event in events:
                master_id = event.get('endpoint', 'master')
                port = override_port if override_port is not None else master_listener_port.get(master_id)
                if port is None:
                    continue
                conn = socket_by_master.get(port)
                if conn is None:
                    conn = socket.create_connection(('127.0.0.1', port))
                    socket_by_master[port] = conn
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
        finally:
            for conn in socket_by_master.values():
                try:
                    conn.close()
                except Exception:
                    pass

    if session:
        send_session(session)

    control_path = os.environ.get('CELEBORN_ORACLE_CONTROL_PATH')
    if control_path:
        def watch_failover():
            last_signature = ''
            while True:
                threading.Event().wait(0.03)
                try:
                    with open(control_path, encoding='utf-8') as handle:
                        state = json.load(handle)
                except Exception:
                    continue
                disabled = state.get('disabledMasters', [])
                signature = ','.join(sorted(disabled))
                if not disabled or signature == last_signature:
                    continue
                last_signature = signature
                target = None
                for master in case['topology']['masters']:
                    if master['id'] not in disabled:
                        target = master['id']
                        break
                if target is not None and session:
                    try:
                        send_session(session, master_listener_port.get(target))
                    except Exception:
                        pass
        threading.Thread(target=watch_failover, daemon=True).start()

    transcript_start = int(os.environ.get('CELEBORN_ORACLE_TRANSCRIPT_START', '0'))
    events = []
    for phase_index, phase in enumerate(case['phases']):
        transcript_file = None
        if phase['kind'] == 'transcript':
            transcript_file = phase.get('transcript')
        elif phase['kind'] == 'semantic':
            transcript_file = phase.get('transcript')
        if transcript_file is None or phase_index < transcript_start:
            continue
        with open(os.path.join(baseline, transcript_file), encoding='utf-8') as handle:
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
                    if mutation == '1' and response[4] == 1:
                        response[15] ^= 0x01
                    elif mutation == '1' and response[4] == 17 and len(response) > 22:
                        response[22] ^= 0x01
                    conn.sendall(response)
        except Exception as error:
            report_error('connection handling', error)
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def serve_connection(name, conn):
        context = ssl_contexts.get(name)
        if context is not None:
            try:
                conn = context.wrap_socket(conn, server_side=True)
            except Exception:
                try:
                    conn.close()
                except Exception:
                    pass
                return
        if name in sasl_listeners:
            if not sasl_handshake(conn):
                try:
                    conn.close()
                except Exception:
                    pass
                return
        handle(name, conn, locks[name])

    def accept(name):
        listener = listeners[name]
        while True:
            try:
                conn, _ = listener.accept()
            except OSError:
                return
            thread = threading.Thread(target=serve_connection, args=(name, conn), daemon=True)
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
        except Exception as error:
            report_error('HTTP handling', error)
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
