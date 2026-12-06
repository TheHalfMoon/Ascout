"""Append finalized metadata delta; keep the immutable packet and prior reviews."""
import hashlib, json, pathlib, re

root = pathlib.Path(__file__).resolve().parent
destination = root.parent / 'engineering/main-control/qualification/native-clean-state/2026-10-26'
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
    source = root / 'clean-state-final-delta-d1de35e.json'
    add(source.name, source, require_sha256(source, '8e1a100f65eaabe163c5c5e2edfc33d6407abd74c26c65a8e4940117469e3634'))
    self_path = pathlib.Path(__file__)
    add('final-review-sidecars.py', self_path, self_path.read_bytes())
    for name, data in members.items():
        write_exclusive(destination / name, data)
    manifest_path = destination / 'review-manifest.json'
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    manifest['records'].extend(records)
    manifest['final_metadata_delta_review'] = {
        'head': 'd1de35ed2095a15db04aeac5ed3333fd97a6b95e',
        'original_sha256': '8e1a100f65eaabe163c5c5e2edfc33d6407abd74c26c65a8e4940117469e3634',
        'verdict': 'NO_SCOPED_FINDINGS',
        'limits': 'Finalized report publication is bookkeeping after review; source/test/packet leaves unchanged. Actual last-head CI, Self truth, eligibility, canonical/postmerge/closing remote gates remain separate.',
    }
    manifest_path.write_bytes((json.dumps(manifest, indent=2) + '\n').encode('utf-8'))
    print(json.dumps({'sidecars': len(manifest['records']) + 1, 'records_added': records}))
