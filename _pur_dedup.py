# -*- coding: utf-8 -*-
"""嘌呤-6-硫醚库入库前去重。

① 批内：规范 SMILES + 互变异构规范化 InChIKey 前 14 位
② 线上库：扫全部分片（工作区优先，解析失败回退 git HEAD 版，兼容并发会话写盘）
③ CSD 四层：A 全键 / B 前 25 / C 前 14 / T 互变异构前 14（CIP SQLite 口径）

输出 _pur_dup.json {'lib':…, 'batch':…, 'csd':{code:'A'|'B'|'C'|'T'}}
"""
import collections
import json
import os
import re
import sqlite3
import subprocess
import sys
import time

from rdkit import Chem, RDLogger
from rdkit.Chem.MolStandardize import rdMolStandardize
RDLogger.DisableLog('rdApp.*')

DATA = r'C:/Users/bc/cocrystal/search/data'
ROOT = r'C:/Users/bc/cocrystal'
CSD = r'C:/Users/bc/WorkBuddy/长沙共晶科技有限公司/csd_inchi_idx.db'
SRCS = ['_pur_rows.jsonl']
OUT = r'C:/Users/bc/cocrystal/_pur_dup.json'

TE = rdMolStandardize.TautomerEnumerator()


def taut_key(smi):
    try:
        m = Chem.MolFromSmiles(smi)
        if m is None:
            return ''
        return Chem.MolToInchiKey(TE.Canonicalize(m)) or ''
    except Exception:
        return ''


def load_shard(path, rel):
    try:
        return json.load(open(path, encoding='utf-8'))
    except Exception:
        try:
            raw = subprocess.check_output(['git', '-C', ROOT, 'show', 'HEAD:' + rel])
            return json.loads(raw.decode('utf-8'))
        except Exception:
            return None


def main():
    t0 = time.time()
    rows = []
    for f in SRCS:
        rows += [json.loads(l) for l in open(os.path.join(ROOT, f), encoding='utf-8')]
    print('候选 %d 条' % len(rows), flush=True)

    for r in rows:
        r['ikt'] = taut_key(r['s']) or r['ik']

    seen_s, seen_k, keep, batch_dup = {}, {}, [], []
    for r in rows:
        k14 = r['ikt'][:14] if r['ikt'] else ''
        hit = None
        if r['s'] in seen_s:
            hit = ('规范SMILES', seen_s[r['s']])
        elif k14 and k14 in seen_k:
            hit = ('骨架/互变异构', seen_k[k14])
        if hit:
            batch_dup.append({'i': r['code'], 'n': r['n'], 'g': r['g'],
                              'why': hit[0], 'same_as': hit[1]})
            continue
        seen_s[r['s']] = r['code']
        if k14:
            seen_k[k14] = r['code']
        keep.append(r)
    print('① 批内去重：剔 %d，余 %d' % (len(batch_dup), len(keep)), flush=True)

    # ---- ② 线上库
    target_s = set(r['s'] for r in keep)
    target_c = set(r['code'] for r in keep)
    man = json.load(open(os.path.join(DATA, 'products.manifest.json'), encoding='utf-8'))
    lib_dup, nscan, bad_shard = {}, 0, 0
    t1 = time.time()
    for k, sh in enumerate(man['shards']):
        arr = load_shard(os.path.join(DATA, sh), 'search/data/' + sh)
        if arr is None:
            bad_shard += 1
            continue
        nscan += len(arr)
        for rec in arr:
            s = rec.get('s')
            if (s and s in target_s) or (rec.get('code') in target_c):
                key = s if (s and s in target_s) else rec.get('code')
                lib_dup[key] = {'code': rec.get('code'), 'n': rec.get('n'),
                                'g': rec.get('g'), 'shard': sh, 'i': rec.get('i')}
        if k % 60 == 0:
            print('   扫 %d/%d 片，累计 %d 条，命中 %d，%.0fs'
                  % (k + 1, len(man['shards']), nscan, len(lib_dup), time.time() - t1), flush=True)
    print('② 线上库：扫 %d 条（%d 片读取失败），同结构命中 %d（%.0fs）'
          % (nscan, bad_shard, len(lib_dup), time.time() - t1), flush=True)

    # ---- ③ CSD 四层
    our_c = collections.defaultdict(list)
    for r in keep:
        for k14 in {r['ik'][:14], (r['ikt'][:14] if r['ikt'] else '')}:
            if k14:
                our_c[k14].append(r)
    cand = collections.defaultdict(set)
    t2 = time.time()
    con = sqlite3.connect('file:' + CSD + '?mode=ro', uri=True)
    for full, b25, b14, formula, ref, inchi in con.execute(
            'SELECT full,b25,b14,formula,refcode,inchi FROM K'):
        if b14 in our_c:
            cand[b14].add((formula, inchi, ref, full, b25))
    con.close()
    print('③ CSD 候选组 %d（%.0fs）' % (len(cand), time.time() - t2), flush=True)

    def fix_inchi(inc):
        return re.sub(r'/([chqtmsb])\1', r'/\1', inc or '')

    dec = {}
    for b14, triples in cand.items():
        keys, tkeys = set(), set()
        for fml, inc, ref, full, b25 in triples:
            try:
                m = Chem.MolFromInchi(fix_inchi(inc))
            except Exception:
                m = None
            if m is None or not m.GetNumAtoms():
                continue
            try:
                keys.add(Chem.MolToInchiKey(m))
            except Exception:
                pass
            try:
                tkeys.add(Chem.MolToInchiKey(TE.Canonicalize(m)))
            except Exception:
                pass
        for r in our_c[b14]:
            ik = r['ik']
            if ik in keys:
                dec[r['code']] = 'A'
            elif any(x[:25] == ik[:25] for x in keys):
                dec[r['code']] = 'B'
            elif any(x[:14] == ik[:14] for x in keys):
                dec[r['code']] = 'C'
            elif r['ikt'] and any(x[:14] == r['ikt'][:14] for x in tkeys):
                dec[r['code']] = 'T'
    cnt = collections.Counter(dec.values())
    print('   CSD：A %d / B %d / C %d / T %d / 合计 %d'
          % (cnt['A'], cnt['B'], cnt['C'], cnt['T'], len(dec)), flush=True)
    for r in keep:
        if r['code'] in dec:
            print('   命中 %s %s  %s' % (dec[r['code']], r['n'], r['s']), flush=True)

    json.dump({'lib': {r['code']: lib_dup[r['s']] for r in keep if r['s'] in lib_dup},
               'libc': {c: v for c, v in lib_dup.items() if c not in target_s},
               'batch': batch_dup, 'csd': dec,
               'scanned': nscan, 'cand': len(keep)},
              open(OUT, 'w', encoding='utf-8'), ensure_ascii=False)
    print('写入 %s | 总计 %.0fs' % (OUT, time.time() - t0), flush=True)


if __name__ == '__main__':
    main()
