"""Publish the finalized combined review without rewriting the 28-member packet."""
import hashlib, json, pathlib, re

root = pathlib.Path(__file__).resolve().parent
destination = root.parent / 'engineering/main-control/qualification/self-browser-readiness/2026-10-27'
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
    path = root / 'browser-readiness-publication-review-eba4030.json'
    add(path.name, path, require_sha256(path, 'a3648312262cd5ae6563088fbb8ec47a1b7a72a587250b613da885e37321e042'))
    self_path = pathlib.Path(__file__)
    add('review-sidecars.py', self_path, self_path.read_bytes())
    for name, data in members.items():
        write_exclusive(destination / name, data)
    manifest = {
        'reviewed_head': 'eba4030904c5cb7692b0febae0acc94596edc58e',
        'reviewed_tree': '922e388f9d127b8ad30ddd12934ac057da49e338',
        'packet_sha256': '9de221cb302c8fb00d313c78d235e8feae54952a3cee9599095b77e10901b0c4',
        'records': records,
        'notice': 'Finalized fresh combined integrated/publication/privacy review, no findings; frozen28-member packet unchanged. Same OpenAI lineage is role separation, not provider-independent certification. Actual final-head setup/matrix/inner Self/eligibility and canonical/closing remote gates remain. Original adverse outcomes/UNKNOWN causes/E00/release blockers retained; no source/deadline/admission/UA-P07 or policy waiver.',
    }
    write_exclusive(destination / 'review-manifest.json', (json.dumps(manifest, indent=2) + '\n').encode('utf-8'))
    print(json.dumps({'sidecars': 3, 'records': records}))
