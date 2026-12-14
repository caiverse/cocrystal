# -*- coding: utf-8 -*-
"""分族命名修复（2026-12-04）：缩氨脲 → 系统名

6 个家族 × 572 = 3,432 条，骨架 (Ar)(2-氨基甲酰肼-1-基)CH-P
  酯型：  [缩氨脲(Ar)甲基]膦酸二乙酯          -> [(2-氨基甲酰肼-1-基)(Ar)甲基]膦酸二乙酯
  游离型：[缩氨脲基氨基(Ar)甲基]膦酸          -> [(2-氨基甲酰肼-1-基)(Ar)甲基]膦酸
"""
import json, os, sys

BASE = r'C:/Users/bc/cocrystal/search/data'


def fix(n, e):
    if '缩氨脲' not in n and 'semicarbazido' not in e:
        return n, e
    # 中文：先长后短
    n = n.replace('[缩氨脲基氨基', '[(2-氨基甲酰肼-1-基)')
    n = n.replace('[缩氨脲', '[(2-氨基甲酰肼-1-基)')
    # 英文：B 族（含多余的 amino）先改，再补右方括号
    e = e.replace('[(semicarbazido)amino](', '[(2-carbamoylhydrazin-1-yl)(')
    e = e.replace('methylphosphonic acid', 'methyl]phosphonic acid')
    e = e.replace('methyl(phenyl)phosphinic acid', 'methyl](phenyl)phosphinic acid')
    # 英文：A 族
    e = e.replace('[(semicarbazido)', '[(2-carbamoylhydrazin-1-yl)')
    return n, e


def main(apply=False):
    man = json.load(open(os.path.join(BASE, 'products.manifest.json'), encoding='utf-8'))
    tot = 0
    for sh in man['shards']:
        p = os.path.join(BASE, sh)
        d = json.load(open(p, encoding='utf-8'))
        dirty = 0
        for r in d:
            n2, e2 = fix(r.get('n', ''), r.get('e', ''))
            if n2 != r['n'] or e2 != r['e']:
                dirty += 1
                if apply:
                    r['n'], r['e'] = n2, e2
        if dirty:
            tot += dirty
            print('%-22s %d' % (sh, dirty))
            if apply:
                tmp = p + '.tmp'
                with open(tmp, 'w', encoding='utf-8') as f:
                    json.dump(d, f, ensure_ascii=False, separators=(',', ':'))
                os.replace(tmp, p)
                man['bytes'][man['shards'].index(sh)] = os.path.getsize(p)
    print('改动 %d' % tot)
    if apply:
        with open(os.path.join(BASE, 'products.manifest.json'), 'w', encoding='utf-8') as f:
            json.dump(man, f, ensure_ascii=False, separators=(',', ':'))
        print('manifest 已同步')


if __name__ == '__main__':
    main('--apply' in sys.argv)
