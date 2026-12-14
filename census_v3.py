# -*- coding: utf-8 -*-
"""第三批命名整改：只读普查，逐规则打印命中数与样本（不写数据）。

R1 英文保留 e：naphthalene-1-yl -> naphthalen-1-yl
R2 中文 yl 后接基团未加括号：4-吡啶基亚甲基 -> (吡啶-4-基)亚甲基
R3 试剂名尾巴：N'-3-氨基苯甲醛 -> 按 SMILES 判 氨基/甲酰基/羧基/羟基/巯基
R4 冗余括号：1-(苯基) -> 1-苯基（三氟甲基 除外）
R5 环上带取代基却没写 基：4-氯喹啉-3-亚甲基 -> (4-氯喹啉-3-基)亚甲基
"""
import glob, json, re, sys
from collections import Counter

DATA = 'C:/Users/bc/cocrystal/search/data'
SHARD = re.compile(r'products\.(\d+)\.json$')
SKIP = set()  # 另一会话正在改的分片，本批不碰

RING = ('吡啶|呋喃|噻吩|吡咯|嘧啶|哒嗪|吡嗪|噻唑|噁唑|异噁唑|咪唑|吡唑|三唑|四唑|'
        '吲哚|萘|喹啉|异喹啉|苯并呋喃|苯并噻吩|咔唑|吖啶|苯')

R1 = re.compile(r'\b(naphthalene|pyridine|quinoline|isoquinoline|pyrimidine|pyridazine|'
                r'pyrazine|thiophene|imidazole|pyrazole|indole|thiazole|oxazole|'
                r'isoxazole|pyrrole|triazole|tetrazole)-(\d+)-yl\b')
R2 = re.compile(r'(?<![\d)）])(\d+)-(%s)基(?=[一-龥])' % RING)
R3 = re.compile(r"N'-\d+-(?:[一-龥（）,]+?)(苯甲醛|苯甲酸|苯胺|苯酚|苯硫酚)")
SIMP = ('苯基|甲基|乙基|丙基|异丙基|丁基|叔丁基|氟|氯|溴|碘|羟基|氨基|甲氧基|'
        '乙氧基|氰基|硝基|羧基|甲酰基|巯基|乙烯基')
R4ZH = re.compile(r'(?<=[\d)])-\((%s)\)' % SIMP)
SIMP_EN = ('phenyl|methyl|ethyl|propyl|isopropyl|butyl|tert-butyl|fluoro|chloro|bromo|'
           'iodo|hydroxy|amino|methoxy|ethoxy|cyano|nitro|carboxy|formyl|mercapto|vinyl')
R4EN = re.compile(r'(?<=[\d)])-\((%s)\)(?![a-z])' % SIMP_EN)
R5 = re.compile(r'(?<![)）\]])((?:\d+,)*\d+-(?:[一-龥]{1,4}-)*?(?:%s))-(\d+)-亚甲基' % RING)


def main():
    cnt = Counter()
    samp = {k: [] for k in ('R1', 'R2', 'R3', 'R4zh', 'R4en', 'R5')}
    for p in sorted(glob.glob(DATA + '/products.*.json')):
        m = SHARD.search(p)
        if not m or int(m.group(1)) in SKIP:
            continue
        for r in json.load(open(p, encoding='utf-8')):
            n, e = r.get('n', ''), r.get('e', '')
            for key, rx, s in (('R1', R1, e), ('R2', R2, n), ('R3', R3, n),
                               ('R4zh', R4ZH, n), ('R4en', R4EN, e), ('R5', R5, n)):
                if rx.search(s):
                    cnt[key] += 1
                    if len(samp[key]) < 4:
                        samp[key].append(s[:100])
    for k in sorted(cnt):
        print('[%s] %d' % (k, cnt[k]))
        for s in samp[k]:
            print('    ', s)


if __name__ == '__main__':
    main()
