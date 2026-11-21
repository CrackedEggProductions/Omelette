import argparse
import hashlib
from pathlib import Path
import re
import tarfile
import tempfile


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest_stream(source, algorithm):
    digest = hashlib.new(algorithm)
    while chunk := source.read(1024 * 1024):
        digest.update(chunk)
    return digest.hexdigest()


def validate(path):
    path = Path(path)
    with tempfile.TemporaryDirectory(prefix='deb-verify-', dir=path.parent) as temporary:
        archives = []
        with path.open('rb') as source:
            require(source.read(8) == b'!<arch>\n', 'Invalid ar magic')
            for expected in ['debian-binary', 'control.tar.gz', 'data.tar.gz']:
                header = source.read(60)
                require(len(header) == 60 and header[58:] == b'`\n', 'Invalid ar header')
                name = header[:16].decode('ascii').strip().rstrip('/')
                require(name == expected, f'Expected ar member {expected}, found {name}')
                size = int(header[48:58])
                require(size >= 0, 'Negative ar member size')
                member_path = Path(temporary) / name
                with member_path.open('xb') as destination:
                    remaining = size
                    while remaining:
                        chunk = source.read(min(remaining, 1024 * 1024))
                        require(bool(chunk), f'Truncated ar member {name}')
                        destination.write(chunk)
                        remaining -= len(chunk)
                if size % 2:
                    require(source.read(1) == b'\n', 'Invalid ar padding')
                archives.append(member_path)
            require(not source.read(1), 'Unexpected extra ar members')
        require(archives[0].read_bytes() == b'2.0\n', 'Invalid Debian binary version')
        with tarfile.open(archives[1], 'r:gz') as control:
            entries = {entry.name.removeprefix('./'): entry for entry in control.getmembers()}
            require(len(entries) == len(control.getmembers()), 'Duplicate control entries')
            for entry in entries.values():
                require(entry.isfile() and entry.uid == entry.gid == 0, 'Invalid control owner/type')
            fields = dict(line.split(': ', 1) for line in control.extractfile(entries['control']).read().decode().splitlines())
            require(fields['Architecture'] == 'amd64', 'Expected amd64 architecture')
            require(fields['Package'] == 'omelette-scheduler', 'Unexpected package name')
            require(re.fullmatch(r'[0-9][A-Za-z0-9.+~:-]*', fields['Version']), 'Invalid package version')
            require(re.fullmatch(r'[^\r\n<>]+ <[^\s<>@]+@[^\s<>@]+>', fields['Maintainer']), 'Invalid maintainer')
            require(bool(fields['Depends'].strip()), 'Missing dependencies')
            for hook in ['postinst', 'prerm', 'postrm']:
                require(entries[hook].mode == 0o755, f'Invalid {hook} mode')
                require(control.extractfile(entries[hook]).read().startswith(b'#!/bin/sh\n'), f'Invalid {hook} interpreter')
            require(control.extractfile(entries['conffiles']).read() == b'/etc/apparmor.d/omelette\n', 'Invalid conffiles')
            checksum_lines = control.extractfile(entries['md5sums']).read().decode().splitlines()
            checksums = {}
            for line in checksum_lines:
                digest, name = line.split('  ', 1)
                require(re.fullmatch('[0-9a-f]{32}', digest) and name not in checksums, 'Invalid checksum record')
                checksums[name] = digest
        verified_files = set()
        seen = set()
        with tarfile.open(archives[2], 'r|gz') as data:
            for entry in data:
                name = entry.name.removeprefix('./')
                require(name not in seen and not name.startswith('/') and '..' not in name.split('/'), 'Unsafe or duplicate data path')
                seen.add(name)
                require(entry.uid == entry.gid == 0, f'Invalid ownership: {name}')
                if entry.isdir():
                    require(entry.mode == 0o755, f'Invalid directory mode: {name}')
                    continue
                if entry.issym():
                    require(name == 'usr/bin/omelette' and entry.linkname == '/opt/Omelette/omelette', 'Unexpected symlink')
                    continue
                require(entry.isfile(), f'Unexpected data type: {name}')
                require(name in checksums, f'Missing checksum: {name}')
                with data.extractfile(entry) as source:
                    prefix = source.read(256)
                    digest = hashlib.md5(prefix)
                    while chunk := source.read(1024 * 1024):
                        digest.update(chunk)
                require(digest.hexdigest() == checksums[name], f'Checksum mismatch: {name}')
                require(entry.mode == (0o755 if prefix.startswith(b'\x7fELF') else 0o644), f'Invalid file mode: {name}')
                if name == 'opt/Omelette/omelette':
                    require(prefix[:6] == b'\x7fELF\x02\x01' and prefix[18:20] == b'\x3e\x00', 'Invalid Linux executable architecture')
                elif name == 'usr/share/icons/hicolor/512x512/apps/omelette.png':
                    require(prefix[:8] == b'\x89PNG\r\n\x1a\n' and prefix[16:24] == (512).to_bytes(4, 'big') * 2, 'Invalid desktop icon')
                elif name == 'opt/Omelette/resources/app.asar':
                    require(entry.size > 0, 'Empty app.asar')
                elif name == 'etc/apparmor.d/omelette':
                    require(b'profile omelette /opt/Omelette/omelette flags=(unconfined)' in prefix and b'userns,' in prefix, 'Invalid AppArmor profile')
                elif name == 'usr/share/applications/omelette.desktop':
                    require(b'Exec=/opt/Omelette/omelette %U\n' in prefix and b'Icon=omelette\n' in prefix and b'StartupWMClass=Omelette\n' in prefix, 'Invalid desktop entry')
                verified_files.add(name)
        require(verified_files == set(checksums), 'Checksum list differs from payload')
        required = {'opt/Omelette/omelette', 'opt/Omelette/resources/app.asar',
                    'opt/Omelette/chrome-sandbox', 'usr/bin/omelette',
                    'usr/share/icons/hicolor/512x512/apps/omelette.png',
                    'usr/share/applications/omelette.desktop', 'etc/apparmor.d/omelette'}
        require(required <= seen, f'Missing required entries: {required - seen}')
    with path.open('rb') as source:
        checksum = digest_stream(source, 'sha256')
    print(f'VALID: {fields["Package"]} {fields["Version"]} {fields["Architecture"]}')
    print(f'Payload: {len(verified_files)} files; checksums, permissions and integration verified')
    print(f'SHA256: {checksum}')
    return checksum


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Independently validate an Omelette Debian installer')
    parser.add_argument('archive', type=Path)
    arguments = parser.parse_args()
    validate(arguments.archive)
