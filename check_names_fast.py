# -*- coding: utf-8 -*-
"""用 prepush_audit.py 的同一套判据快速复核命名（不含 InChIKey，纯字符串）"""
import json, os, sys, collections
sys.path.insert(0, r'C:/Users/bc/cocrystal')
from prepush_audit import BAD_NAME_RE, BAD_NAME_RE2, paren_ok, CODE_RE, DATA, SHARD_RE, make_code, inchikey_from_smiles

man = json.load(open(os.path.join(DATA, 'products.manifest.json'), encoding='utf-8'))
tot = 0
bad = collections.Counter()
samp = collections.defaultdict(list)
for sh in man['shards']:
    d = json.load(open(os.path.join(DATA, sh), encoding='utf-8'))
    tot += len(d)
    for r in d:
        for k in ('n', 'e'):
            v = r.get(k, '')
            if BAD_NAME_RE.search(v) or BAD_NAME_RE2.search(v):
                bad['bad_' + k] += 1
                if len(samp['bad_' + k]) < 5: samp['bad_' + k].append(v[:100])
            elif not paren_ok(v):
                bad['paren_' + k] += 1
                if len(samp['paren_' + k]) < 5: samp['paren_' + k].append(v[:100])
        if not CODE_RE.match(r.get('code', '')):
            bad['code'] += 1
    smis = {r['s'] for r in d}; ens = {r['e'] for r in d}; zhs = {r['n'] for r in d}
    if len(ens) != len(smis): bad['en_bij'] += 1
    if len(zhs) != len(smis): bad['zh_bij'] += 1
    if len(d) != len(smis): bad['smi_dup'] += 1
print('记录', tot, '分片', len(man['shards']))
for k, v in bad.items():
    print('  %-10s %d' % (k, v))
    for s in samp.get(k, [])[:3]: print('      ', s)
print('OK' if not bad else 'FAIL')
