"""Publish finalized reviews without rewriting the fixed 118-member packet."""
import hashlib, json, pathlib, re

root = pathlib.Path(__file__).resolve().parent
destination = root.parent / 'engineering/main-control/qualification/native-clean-state/2026-10-26'
members, records = {}, []


def sha(value):
    return hashlib.sha256(value).hexdigest()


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
    for name, digest in [
        ('clean-state-integrated-review-a757b2a.json', '17d67f376d63eae2366e0e5f563155777ec826e5f77339fd38a3c5daf1aa4853'),
        ('clean-state-publication-review-a757b2a.json', 'f5f4b761c46eaa85100bbfcbde502594d06a5571b76eb56a4d53d1307ace6516'),
    ]:
        source = root / name
        add(name, source, require_sha256(source, digest))
    self_path = pathlib.Path(__file__)
    add('review-sidecars.py', self_path, self_path.read_bytes())
    for name, data in members.items():
        write_exclusive(destination / name, data)
    manifest = {
        'reviewed_head': 'a757b2a37ed82d67147e410c159c485d0f1e2219',
        'reviewed_tree': '8e63eded02bd2f3f7fd0c91b586daea29c551044',
        'packet_sha256': '64d613267d3acb6b56294a23fcecf06aab5b3dc6d45d2fa31bd0650cccce2723',
        'records': records,
        'notice': 'Finalized fresh integrated and privacy/publication reviews, no scoped must-fix. Shared OpenAI lineage, not provider-independent certification. Frozen118-member packet unchanged; exact-head CI/Self/live eligibility and canonical/postmerge/closing remote gates remain. All local failures and unknown original initialization cause retained; E00/release BLOCKED.',
    }
    write_exclusive(destination / 'review-manifest.json', (json.dumps(manifest, indent=2) + '\n').encode('utf-8'))
    print(json.dumps({'sidecars': 4, 'records': records}))
