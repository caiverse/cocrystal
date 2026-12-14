# -*- coding: utf-8 -*-
"""客观畸形名扫描（2026-12-04）
R1 重复位次前缀： 1-甲基-6-甲基  -> 应为 1,6-二甲基
R2 缺括号：      6-4-(Trifluoromethyl)phenyl / 1-4-methylphenyl
R3 邻间对：      6-(邻氟苯氨基)
R4 缩氨脲
R5 简单取代基多余括号： 4-(苯基)
R6 英文首字母大写
"""
import json, os, re, collections
BASE = 'search/data'
man = json.load(open(os.path.join(BASE, 'products.manifest.json'), encoding='utf-8'))

R1 = re.compile(r'(?:^|[-\[])(\d+)-([\u4e00-\u9fa5]+?)-(\d+)-\2(?:[-\]]|$)')
R2 = re.compile(r'(?:^|[-\[(])\d+-\d+-(?:[a-zA-Z]|[\u4e00-\u9fa5])')
R3 = re.compile(r'[邻间对]')
R4 = re.compile(r'缩氨脲')
R5 = re.compile(r'\(\s*(苯基|甲基|乙基|羟基|氨基|氯|溴|氟|碘)\s*\)')
R6 = re.compile(r'^[A-Z]')

def main():
    cnt = collections.Counter(); byg = collections.defaultdict(collections.Counter)
    samp = collections.defaultdict(list)
    for sh in man['shards']:
        for r in json.load(open(os.path.join(BASE, sh), encoding='utf-8')):
            n, e, g = r.get('n', ''), r.get('e', ''), r.get('g', '')
            for k, p, f in (('R1', R1, n), ('R2', R2, e), ('R2cn', R2, n), ('R3', R3, n),
                            ('R4', R4, n), ('R5', R5, n), ('R5en', R5, e), ('R6', R6, e)):
                if p.search(f):
                    cnt[k] += 1; byg[k][g] += 1
                    if len(samp[k]) < 6: samp[k].append((g, n[:70], e[:70]))
    for k in ['R1', 'R2', 'R2cn', 'R3', 'R4', 'R5', 'R5en', 'R6']:
        print('%s  %d' % (k, cnt[k]))
        for x in byg[k].most_common(5): print('    %-40s %d' % x)
        for x in samp[k][:3]: print('      e.g.', x)

if __name__ == '__main__':
    main()
