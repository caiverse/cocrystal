# -*- coding: utf-8 -*-
"""把结构重建的吲唑名字写入 107/108，并同步 products.manifest.json 的 bytes。"""
import json
import os
import collections
from rdkit import Chem, RDLogger
import indazole_names as IN

RDLogger.DisableLog('rdApp.*')

D = 'search/data/'
TARGETS = ['products.107.json', 'products.108.json']


def main(write=False):
    mani = json.load(open(D + 'products.manifest.json', encoding='utf-8'))
    sizes = {}
    for fn in TARGETS:
        rows = json.load(open(D + fn, encoding='utf-8'))
        fail = []
        stat = collections.Counter()
        for r in rows:
            m = Chem.MolFromSmiles(r['s'])
            if m is None:
                fail.append((r['i'], 'bad-mol'))
                continue
            got, err = IN.build(m)
            if got is None:
                fail.append((r['i'], err))
                continue
            cn, en = got
            if cn != r['n']:
                stat['cn'] += 1
            if en != r['e']:
                stat['en'] += 1
            r['n'], r['e'] = cn, en
        print('%s: %d 条 | 改中文 %d | 改英文 %d | 失败 %d' % (fn, len(rows), stat['cn'], stat['en'], len(fail)))
        for i, e in fail[:5]:
            print('   ', i, e)
        if write and not fail:
            p = D + fn
            json.dump(rows, open(p, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
            sizes[fn] = os.path.getsize(p)
            print('   写出 %s  %d bytes' % (fn, sizes[fn]))
    if write and sizes:
        hit = 0
        for k, name in enumerate(mani['shards']):
            if name in sizes:
                old = mani['bytes'][k]
                mani['bytes'][k] = sizes[name]
                hit += 1
                print('   manifest[%d] %s: %d -> %d' % (k, name, old, sizes[name]))
        assert hit == len(sizes), '分片未全部命中: %d/%d' % (hit, len(sizes))
        json.dump(mani, open(D + 'products.manifest.json', 'w', encoding='utf-8'),
                  ensure_ascii=False, separators=(',', ':'))
        print('   manifest 已更新')
    # 全量核对 bytes
    bad = []
    for k, name in enumerate(mani['shards']):
        p = D + name
        if not os.path.exists(p):
            bad.append((name, 'missing'))
            continue
        real = os.path.getsize(p)
        if real != mani['bytes'][k]:
            bad.append((name, mani['bytes'][k], real))
    print('bytes 不符分片: %d' % len(bad), bad[:5])


if __name__ == '__main__':
    import sys
    main('--write' in sys.argv)
