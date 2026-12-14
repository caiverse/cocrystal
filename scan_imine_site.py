# -*- coding: utf-8 -*-
"""扫「醛基残留 + 亚胺并存」的条目（名字含亚甲基的子集），找亚胺成错位置的产物。
输出 _imine_site_issues.json
"""
import json, os, glob, sys
from rdkit import Chem, RDLogger
RDLogger.DisableLog('rdApp.*')

DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'search', 'data')
ALD = Chem.MolFromSmarts('[CX3H1](=O)[#6,#7,#8,#16]')
IMIN = Chem.MolFromSmarts('[CX3H1]=[NX2]')
KET = Chem.MolFromSmarts('[CX3](=O)[CX4,c]')

def main():
    hits = []
    per_g = {}
    per_s = {}
    seen = 0
    for p in sorted(glob.glob(os.path.join(DATA, 'products.[0-9]*.json'))):
        sn = os.path.basename(p)
        try:
            rows = json.load(open(p, encoding='utf-8'))
        except Exception:
            continue
        for r in rows:
            n = r.get('n') or ''
            if '亚甲' not in n:
                continue
            seen += 1
            s = r.get('s') or ''
            m = Chem.MolFromSmiles(s)
            if m is None:
                continue
            if m.GetSubstructMatches(ALD) and m.GetSubstructMatches(IMIN) and m.GetSubstructMatches(KET):
                hits.append({'code': r.get('code'), 'i': r.get('i'), 'g': r.get('g'),
                             'n': n, 'e': r.get('e'), 's': s, 'f': r.get('f'),
                             'a': r.get('a'), 'r': r.get('r'), 'shard': sn})
                per_g[r.get('g')] = per_g.get(r.get('g'), 0) + 1
                per_s[sn] = per_s.get(sn, 0) + 1
        print('  %s  累计命中 %d' % (sn, len(hits)), flush=True)
    rep = {'scanned': seen, 'hits': len(hits), 'by_group': per_g, 'by_shard': per_s,
           'rows': hits}
    dst = os.path.join(DATA, '_imine_site_issues.json')
    json.dump(rep, open(dst, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    print('扫描 %d，命中 %d' % (seen, len(hits)))
    print('库族:', json.dumps(per_g, ensure_ascii=False))
    print('分片:', json.dumps(per_s, ensure_ascii=False))
    print('->', dst)

if __name__ == '__main__':
    main()
