# -*- coding: utf-8 -*-
"""针对性修补少量坏名（按旧名精确匹配），并同步 manifest bytes。"""
import json
import os
import sys

D = 'search/data/'

PATCH = {
    'products.49.json': [
        ('Benzenamine, 2-chloro-5-(trifluoromethyl)-', '2-chloro-5-(trifluoromethyl)aniline'),
        ('Benzenamine, 3,5-bis(trifluoromethyl)-', '3,5-bis(trifluoromethyl)aniline'),
        ('Benzenamine, 2-chloro-4-fluoro-', '2-chloro-4-fluoroaniline'),
        ('Benzenamine, 2,6-dimethoxy-', '2,6-dimethoxyaniline'),
        ('Benzaldehyde, 3-amino-', '3-aminobenzaldehyde'),
    ],
    'products.50.json': [
        ('肼基甲酸苄酯（Cbz-肼）', '肼基甲酸苄酯'),
        ('9-芴甲氧羰基肼（Fmoc-肼）', '9-芴甲氧羰基肼'),
        ('9-Fluorenylmethyl Carbazate', '9-fluorenylmethyl carbazate'),
    ],
}


def main(write=False):
    mani = json.load(open(D + 'products.manifest.json', encoding='utf-8'))
    sizes = {}
    for fn, pairs in PATCH.items():
        rows = json.load(open(D + fn, encoding='utf-8'))
        hit = {old: 0 for old, _ in pairs}
        for r in rows:
            for f in ('n', 'e'):
                for old, new in pairs:
                    if r[f] == old:
                        r[f] = new
                        hit[old] += 1
        print(fn, {k[:28]: v for k, v in hit.items()})
        miss = [k for k, v in hit.items() if v == 0]
        if miss:
            print('  未命中:', miss)
        if write:
            p = D + fn
            json.dump(rows, open(p, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
            sizes[fn] = os.path.getsize(p)
    if write and sizes:
        for k, name in enumerate(mani['shards']):
            if name in sizes:
                old = mani['bytes'][k]
                mani['bytes'][k] = sizes[name]
                print('  manifest %s: %d -> %d' % (name, old, sizes[name]))
        json.dump(mani, open(D + 'products.manifest.json', 'w', encoding='utf-8'),
                  ensure_ascii=False, separators=(',', ':'))
    bad = [(n, mani['bytes'][k], os.path.getsize(D + n))
           for k, n in enumerate(mani['shards']) if os.path.getsize(D + n) != mani['bytes'][k]]
    print('bytes 不符:', len(bad), bad[:3])


if __name__ == '__main__':
    main('--write' in sys.argv)
