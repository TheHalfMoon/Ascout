"""Publish finalized integrated/privacy reports separately; never rewrite the frozen ZIP."""
import hashlib, json, pathlib, re, sys

root = pathlib.Path(__file__).resolve().parent
destination = root.parent / 'engineering/main-control/qualification/packaging-invocation/2026-10-26'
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
    if len(sys.argv) != 3 or not all(re.fullmatch('[a-f0-9]{64}', value) for value in sys.argv[1:]):
        raise ValueError('Usage: review-sidecars.py <integration_sha256> <publication_sha256>')
    for name, expected in zip(['packaging-integration-509d89e.json', 'packaging-publication-509d89e.json'], sys.argv[1:]):
        source = root / name
        add(name, source, require_sha256(source, expected))
    self_path = pathlib.Path(__file__)
    add('review-sidecars.py', self_path, self_path.read_bytes())
    for name, data in members.items():
        write_exclusive(destination / name, data)
    manifest = {
        'reviewed_head': '509d89e56a3636d9da9ae6a276f34f21070d4834',
        'records': records,
        'notice': 'Finalized fresh integration/publication observations, shared OpenAI lineage. Frozen76member ZIP unchanged. Actual final-head CI/Self/eligibility and canonical/postmerge/closing remote gates remain separate. No release approval, provider-independent certification, authority or historical failure erasure.',
    }
    write_exclusive(destination / 'review-manifest.json', (json.dumps(manifest, indent=2) + '\n').encode('utf-8'))
    print(json.dumps({'sidecars': len(members) + 1, 'records': records}))
