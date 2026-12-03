# -*- coding: utf-8 -*-
"""把 shard13_names.json 里的新名写回 products.13.json, 并同步 manifest 字节数。
只改 n/e 两个字段, 不动 s/code/f 等。写前做结构-名字一一对应终检。"""
import json, os, sys
from rdkit import Chem, RDLogger
RDLogger.DisableLog('rdApp.*')

DATA = 'C:/Users/bc/cocrystal/search/data'
SH = 13
NEW = 'C:/Users/bc/cocrystal/shard13_names.json'


def main():
    p = os.path.join(DATA, 'products.%d.json' % SH)
    arr = json.load(open(p, encoding='utf-8'))
    new = json.load(open(NEW, encoding='utf-8'))
    by = {r['code']: r for r in arr}
    miss = [c for c in new if c not in by]
    if miss:
        print('名字表里有码不在分片: %s' % miss[:5]); return 1
    # 终检: 每个新名唯一对应一个规范 SMILES
    nm2s, s2nm = {}, {}
    n_cn = n_en = 0
    for c, (cn, en) in new.items():
        s = Chem.MolToSmiles(Chem.MolFromSmiles(by[c]['s']))
        if cn in nm2s and nm2s[cn] != s:
            print('中文同名异构: %s' % cn); return 1
        if en in s2nm and s2nm[en] != cn:
            pass
        nm2s[cn] = s
        n_cn += 1
    en2s = {}
    for c, (cn, en) in new.items():
        s = Chem.MolToSmiles(Chem.MolFromSmiles(by[c]['s']))
        if en in en2s and en2s[en] != s:
            print('英文同名异构: %s' % en); return 1
        en2s[en] = s
        n_en += 1
    if len(set(nm2s.values())) != len(nm2s) or len(set(en2s.values())) != len(en2s):
        print('名字数 != 结构数'); return 1

    ch_cn = ch_en = 0
    for c, (cn, en) in new.items():
        r = by[c]
        if r.get('n') != cn:
            r['n'] = cn; ch_cn += 1
        if r.get('e') != en:
            r['e'] = en; ch_en += 1
    raw = json.dumps(arr, ensure_ascii=False, separators=(',', ':'))
    open(p, 'w', encoding='utf-8', newline='\n').write(raw)
    b = os.path.getsize(p)
    mp = os.path.join(DATA, 'products.manifest.json')
    man = json.load(open(mp, encoding='utf-8'))
    old = man['bytes'][SH]
    man['bytes'][SH] = b
    json.dump(man, open(mp, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
    print('分片 %d: %d 条 | 改中文 %d | 改英文 %d | manifest bytes %d -> %d'
          % (SH, len(arr), ch_cn, ch_en, old, b))
    print('全库 bytes 校验: ', end='')
    bad = 0
    for i, v in enumerate(man['bytes']):
        fp = os.path.join(DATA, 'products.%d.json' % i)
        if os.path.getsize(fp) != v:
            bad += 1
    print('不符 %d 片' % bad)
    return 0


if __name__ == '__main__':
    sys.exit(main())
