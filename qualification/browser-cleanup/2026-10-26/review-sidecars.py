"""Publish finalized reviews and frozen preparation source; never rewrite ZIP."""
import hashlib, json, pathlib, re

root = pathlib.Path(__file__).resolve().parent
destination = root.parent / 'engineering/main-control/qualification/browser-cleanup/2026-10-26'
members, records = {}, []


def sha(data):
    return hashlib.sha256(data).hexdigest()


def require_sha256(path, expected):
    data = path.read_bytes()
    actual = sha(data)
    if actual != expected:
        raise ValueError(f'SHA-256 mismatch for {path.name}: expected {expected}, got {actual}')
    return data


def sanitize(data):
    text = data.decode('utf-8-sig', errors='replace')
    text = re.sub(r'(?i)[a-z]:[\\/]+Users[\\/]+[^\\/\s"\']+', '<USERPROFILE>', text)
    text = re.sub(r'(?i)/mnt/[a-z]/Users/[^/\s"\\]+', '<WSL_USERPROFILE>', text)
    text = re.sub(r'/home/[^/\s"\\]+', '<LINUX_HOME>', text)
    return text.encode('utf-8')


def minimize(value):
    if isinstance(value, dict):
        return {
            k: minimize(v)
            for k, v in value.items()
            if k not in {'author_email', 'committer_email', 'raw_signature'}
        }
    if isinstance(value, list):
        return [minimize(item) for item in value]
    return value


def add(name, src_path, raw_bytes=None):
    raw = src_path.read_bytes() if raw_bytes is None else raw_bytes
    published = sanitize(raw)
    if name.endswith('.json'):
        parsed = minimize(json.loads(published.decode('utf-8')))
        published = sanitize((json.dumps(parsed, indent=2, ensure_ascii=False) + '\n').encode('utf-8'))
    members[name] = published
    records.append({
        'path': name,
        'original_sha256': sha(raw),
        'published_sha256': sha(published),
        'bytes': len(published),
        'transformed': raw != published,
    })


def write_exclusive(target, data):
    with open(target, 'xb') as handle:
        handle.write(data)


if __name__ == '__main__':
    for name, expected in [
        ('cleanup-review-integration-ee4fbb7.json', '23f03169df948c7a0445c251f06f7b8dec612db9df3f503ce0f9f152094b8268'),
        ('cleanup-publication-review-ee4fbb7.json', '0e0215f76e8f5fb2b6aac6086165d8535e176fa12facd63df9880d097e4205b1'),
    ]:
        source = root / name
        add(name, source, require_sha256(source, expected))
    source = root.parent / 'engineering/phase-e04/testerarmy-control.mjs'
    prep_bytes = require_sha256(source, 'bfd38ca3ce933c5a72fdc0dfc7d7aedde8b3ab71f637701c80fe7563d6373100')
    add('preparation-source.mjs', source, prep_bytes)
    if members['preparation-source.mjs'] != prep_bytes:
        raise ValueError('preparation-source.mjs unexpectedly modified during sanitization')
    self_path = pathlib.Path(__file__)
    add('review-sidecars.py', self_path, self_path.read_bytes())
    for name, data in members.items():
        write_exclusive(destination / name, data)
    manifest = {
        'reviewed_head': 'ee4fbb7143295028b2657fe9d396971917ee824d',
        'records': records,
        'notice': 'Finalized fresh review observations, shared OpenAI lineage. One worth-considering missing preparation-source item is addressed by publishing the exact frozen upstream driver separately, for historical derivation replay after restoring recorded paths. It is not the driver used in current native execution: use scripts/cleanup_testerarmy_control.mjs from the frozen ZIP for that. Original104-member ZIP unchanged; no merge approval, release readiness, independent-provider certification or gate waiver.',
    }
    write_exclusive(destination / 'review-manifest.json', (json.dumps(manifest, indent=2) + '\n').encode('utf-8'))
    print(json.dumps({'sidecars': len(members) + 1, 'records': records}))
