# -*- coding: utf-8 -*-
"""邻/间/对 → 数字位次（2026-12-04）

原则：能用数字位次的全部改数字；只有「邻苯二甲酸 / 邻苯二磺酸 / 藜芦醛」
这类以邻间对命名的保留名，改写成系统母体 + 数字。
"""
import json, os, re, sys

BASE = r'C:/Users/bc/cocrystal/search/data'

# 先替换的保留名（长 → 短）
CN_NAMED = [
    ('邻苯二甲酸', '苯-1,2-二甲酸'), ('间苯二甲酸', '苯-1,3-二甲酸'), ('对苯二甲酸', '苯-1,4-二甲酸'),
    ('邻苯二磺酸', '苯-1,2-二磺酸'), ('间苯二磺酸', '苯-1,3-二磺酸'), ('对苯二磺酸', '苯-1,4-二磺酸'),
    ('邻藜芦醛亚甲基', '2,3-二甲氧基苯亚甲基'),
    ('邻藜芦亚甲基', '2,3-二甲氧基苯亚甲基'),
    ('邻藜芦醛', '2,3-二甲氧基苯甲醛'),
    ('邻藜芦', '2,3-二甲氧基苯'),
    ('邻香草', '2-羟基-3-甲氧基苯'),
]

EN_NAMED = [
    ('o-phthalic', 'benzene-1,2-dicarboxylic'), ('m-phthalic', 'benzene-1,3-dicarboxylic'),
    ('p-phthalic', 'benzene-1,4-dicarboxylic'),
    ('o-benzenedisulfonic', 'benzene-1,2-disulfonic'),
    ('m-benzenedisulfonic', 'benzene-1,3-disulfonic'),
    ('p-benzenedisulfonic', 'benzene-1,4-disulfonic'),
    ('o-veratraldehydemethylene', '2,3-dimethoxybenzylidene'),
    ('o-veratraldehyde', '2,3-dimethoxybenzaldehyde'),
    ('o-toluidine', '2-methylphenyl'), ('m-toluidine', '3-methylphenyl'),
    ('p-toluidine', '4-methylphenyl'),
    ('o-tolyl', '2-methylphenyl'), ('m-tolyl', '3-methylphenyl'),
    ('p-tolyl', '4-methylphenyl'),
    ('p-anisidine', '4-methoxyphenyl'),
    ('m-cresol', '3-methylphenol'), ('p-cresol', '4-methylphenol'),
    ('o-cresol', '2-methylphenol'),
    ('o-xylene', '1,2-dimethylbenzene'), ('m-xylene', '1,3-dimethylbenzene'),
    ('p-xylene', '1,4-dimethylbenzene'),
]

CN_MAP = {'邻': '2', '间': '3', '对': '4'}


def fix_cn(n):
    for a, b in CN_NAMED:
        n = n.replace(a, b)
    # 通用：邻/间/对 + 取代基/环 → 数字位次
    n = re.sub(r'([邻间对])(?=[\u4e00-\u9fa5])', lambda m: CN_MAP[m.group(1)] + '-', n)
    # 甲苯基 → 甲基苯基；苯胺基 → 苯氨基
    n = n.replace('甲苯基', '甲基苯基')
    return n


def fix_en(e):
    for a, b in EN_NAMED:
        e = e.replace(a, b)
    return e


def main(apply=False):
    man = json.load(open(os.path.join(BASE, 'products.manifest.json'), encoding='utf-8'))
    tot = 0
    for sh in man['shards']:
        p = os.path.join(BASE, sh)
        d = json.load(open(p, encoding='utf-8'))
        dirty = 0
        for r in d:
            n2, e2 = fix_cn(r.get('n', '')), fix_en(r.get('e', ''))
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
