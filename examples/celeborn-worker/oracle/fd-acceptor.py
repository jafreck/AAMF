#!/usr/bin/env python3
import os
import queue
import socket
import struct
import sys
import threading

HDR = struct.Struct('>BII')
write_lock = threading.Lock()
state_lock = threading.Lock()
conns = {}
disabled = set()
next_conn_id = 1
stdout_fd = sys.stdout.fileno()
stdin_fd = sys.stdin.fileno()
CLOSE_SENTINEL = object()
SHUTDOWN_WR_SENTINEL = object()

MSG_OPEN = 1
MSG_DATA = 2
MSG_CLOSE = 3
CMD_WRITE = 1
CMD_CLOSE = 2
CMD_RST = 3
CMD_DISABLE_FD = 4
CMD_ENABLE_FD = 5
CMD_SHUTDOWN_WR = 6


def write_all(fd, data):
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        view = view[written:]


def send_msg(kind, a, payload=b''):
    frame = HDR.pack(kind, a, len(payload)) + payload
    with write_lock:
        try:
            write_all(stdout_fd, frame)
        except OSError:
            pass


def read_exact(fd, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = os.read(fd, n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def close_conn(conn_id, rst=False):
    with state_lock:
        entry = conns.pop(conn_id, None)
    if entry is None:
        return
    sock = entry['sock']
    entry['out_q'].put(None)
    if rst:
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack('ii', 1, 0))
        except OSError:
            pass
        try:
            sock.shutdown(socket.SHUT_RD)
        except OSError:
            pass
    else:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
    try:
        sock.close()
    except OSError:
        pass


def write_pump(conn_id, entry):
    sock = entry['sock']
    out_q = entry['out_q']
    try:
        while True:
            item = out_q.get()
            if item is None:
                break
            if item is CLOSE_SENTINEL:
                close_conn(conn_id, False)
                break
            if item is SHUTDOWN_WR_SENTINEL:
                try:
                    sock.shutdown(socket.SHUT_WR)
                except OSError:
                    pass
                with state_lock:
                    entry['write_closed'] = True
                    both_closed = entry['read_closed']
                if both_closed:
                    close_conn(conn_id, False)
                break
            sock.sendall(item)
    except OSError:
        close_conn(conn_id, False)
        send_msg(MSG_CLOSE, conn_id)


def pump_conn(conn_id, entry):
    sock = entry['sock']
    try:
        while True:
            data = sock.recv(65536)
            if not data:
                break
            send_msg(MSG_DATA, conn_id, data)
    except OSError:
        pass
    finally:
        try:
            sock.shutdown(socket.SHUT_RD)
        except OSError:
            pass
        with state_lock:
            entry['read_closed'] = True
            both_closed = entry['write_closed']
        send_msg(MSG_CLOSE, conn_id)
        if both_closed:
            close_conn(conn_id, False)


def accept_loop(fd_index, fd_num):
    listener = socket.socket(fileno=fd_num)
    listener.setblocking(True)
    while True:
        try:
            conn, _ = listener.accept()
        except OSError:
            break
        try:
            conn.setblocking(True)
            conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
        with state_lock:
            is_disabled = fd_index in disabled
            if not is_disabled:
                global next_conn_id
                conn_id = next_conn_id
                next_conn_id += 1
                entry = {
                    'sock': conn,
                    'fd_index': fd_index,
                    'out_q': queue.Queue(),
                    'read_closed': False,
                    'write_closed': False,
                }
                conns[conn_id] = entry
        if is_disabled:
            try:
                conn.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack('ii', 1, 0))
            except OSError:
                pass
            try:
                conn.close()
            except OSError:
                pass
            continue
        send_msg(MSG_OPEN, fd_index, struct.pack('>I', conn_id))
        reader = threading.Thread(target=pump_conn, args=(conn_id, entry), daemon=True)
        writer = threading.Thread(target=write_pump, args=(conn_id, entry), daemon=True)
        reader.start()
        writer.start()


def command_loop():
    while True:
        header = read_exact(stdin_fd, HDR.size)
        if header is None:
            break
        cmd, target, length = HDR.unpack(header)
        payload = read_exact(stdin_fd, length) if length > 0 else b''
        if payload is None:
            break
        if cmd == CMD_WRITE:
            with state_lock:
                entry = conns.get(target)
            if entry is not None:
                entry['out_q'].put(payload)
        elif cmd == CMD_CLOSE:
            with state_lock:
                entry = conns.get(target)
            if entry is not None:
                entry['out_q'].put(CLOSE_SENTINEL)
        elif cmd == CMD_SHUTDOWN_WR:
            with state_lock:
                entry = conns.get(target)
            if entry is not None:
                entry['out_q'].put(SHUTDOWN_WR_SENTINEL)
        elif cmd == CMD_RST:
            close_conn(target, True)
        elif cmd == CMD_DISABLE_FD:
            to_close = []
            with state_lock:
                disabled.add(target)
                for cid, entry in list(conns.items()):
                    if entry['fd_index'] == target:
                        to_close.append(cid)
            for cid in to_close:
                close_conn(cid, True)
        elif cmd == CMD_ENABLE_FD:
            with state_lock:
                disabled.discard(target)
    os._exit(0)


def main():
    count = int(sys.argv[1])
    for idx in range(count):
        t = threading.Thread(target=accept_loop, args=(idx, 3 + idx), daemon=True)
        t.start()
    command_loop()


if __name__ == '__main__':
    main()
