# -*- coding: utf-8 -*-
"""第三批命名整改（2026-12-05）

R1 英文保留 e 的旧式：naphthalene-1-yl -> naphthalen-1-yl（indole/pyrazine/pyridine 同理）
R2 中文 yl 后还接基团却没加括号：4-吡啶基亚甲基 -> (吡啶-4-基)亚甲基
   连带把前面挂在该环上的取代前缀收进括号：2-氨基-4-吡啶基亚甲基 -> (2-氨基吡啶-4-基)亚甲基
R5 环上带取代基、却漏写「基」直接接亚甲基：4-氯喹啉-3-亚甲基 -> (4-氯喹啉-3-基)亚甲基
R3 N'-<试剂名> 尾巴：N'-3-氨基苯甲醛 -> 按 SMILES 判芳环真实取代基（甲酰基/羧基/氨基/羟基/巯基）
R4 冗余括号：1-(苯基) -> 1-苯基（三氟甲基/trifluoromethyl 保留括号，属惯例）

不碰：另一会话正在改的 40 个分片（CSD d 字段），脚本里 SKIP 写死；
      manifest 以 HEAD 版为基准改写，只更新本脚本写过的分片 bytes。
安全：逐分片「一名一结构」不变量核验，变差整片回滚；原子写 + 幂等。
用法：python fix_names_v3.py [--apply]
"""
import json, os, re, subprocess, sys, collections

from rdkit import Chem, RDLogger
RDLogger.DisableLog('rdApp.*')
import aryl_namer

BASE = 'C:/Users/bc/cocrystal/search/data'
REPO = 'C:/Users/bc/cocrystal'
SHARD_RE = re.compile(r'products\.(\d+)\.json$')

# 另一会话在改的分片，本批一律不写
SKIP = set()   # 另一会话的 40 片已提交，本批全部纳入

RING_LIST = ['吡啶', '吡嗪', '嘧啶', '哒嗪', '三嗪', '四嗪', '吡咯', '咪唑', '吡唑', '三唑',
             '四唑', '噁唑', '异噁唑', '噻唑', '异噻唑', '噁二唑', '噻二唑', '噻三唑',
             '噁三唑', '呋咱', '呋喃', '噻吩', '吡喃', '氧杂蒽', '吲哚', '吲唑', '嘌呤',
             '喹啉', '异喹啉', '萘啶', '喹唑啉', '喹喔啉', '酞嗪', '噌啉', '吖啶',
             '吩噻嗪', '吩噁嗪', '咔唑', '萘', '蒽', '菲', '芘', '芴', '茚', '薁',
             '苯并呋喃', '苯并噻吩', '苯并咪唑', '苯并噁唑', '苯并噻唑', '苯并三唑',
             '苯并二噁英', '色酮', '香豆素']
RING = '|'.join(sorted(RING_LIST, key=len, reverse=True)) + \
       r'|[\u4e00-\u9fa5]+并\[[0-9a-z,\-]+\][\u4e00-\u9fa5]+'
# 两种前缀形态（中文取代前缀与环名之间不加连字符，这是规则，不是笔误）：
#   PRE_H  带尾连字符：2-氨基- 4-吡啶基…   （后面还跟位次）
#   PRE_A  不带尾连字符：2-氯 直接贴环名    （取代基已收尾）
PRE_H = r'(?:\d+(?:,\d+)?-[^()（）\[\]\d\-]{1,8}-)*'
PRE_A = r'(?:\d+(?:,\d+)?-[^()（）\[\]\d\-]{1,8})*'

R1 = re.compile(r'\b(naphthalene|pyridine|quinoline|isoquinoline|pyrimidine|pyridazine|'
                r'pyrazine|thiophene|imidazole|pyrazole|indole|thiazole|oxazole|'
                r'isoxazole|pyrrole|triazole|tetrazole)-(\d+)-yl\b')
R2 = re.compile(r'(?<![)\]）])(%s)(\d+)-(%s)基(?=[一-龥])' % (PRE_H, RING))
R5 = re.compile(r'(?<![)\]）])(%s)((?:[\d,]+-)?(?:%s))-(\d+)-亚甲基' % (PRE_A, RING))
R3ZH = re.compile(r"N'-\d+-(?:[一-龥]+-?)*?(苯甲醛|苯甲酸|苯胺|苯酚|苯硫酚)")
R3EN = re.compile(r"N'-\(([^()]*)\)(?=pyridazine)")

SIMP = ('苯基|甲基|乙基|丙基|异丙基|丁基|叔丁基|氟|氯|溴|碘|羟基|氨基|甲氧基|'
        '乙氧基|氰基|硝基|羧基|甲酰基|巯基|乙烯基')
R4ZH = re.compile(r'(?<=[\d)])-\((%s)\)' % SIMP)
SIMP_EN = ('phenyl|methyl|ethyl|propyl|isopropyl|butyl|tert-butyl|fluoro|chloro|bromo|'
           'iodo|hydroxy|amino|methoxy|ethoxy|cyano|nitro|carboxy|formyl|mercapto|vinyl')
R4EN = re.compile(r'(?<=[\d)])-\((%s)\)(?![a-z])' % SIMP_EN)
# R6/R7 不带撇的 N- 取代基（带撇的 N'- 已在第二批补过，已带括号的不匹配 → 幂等）
R6 = re.compile(r"(?<![A-Za-z'])N-(?=\d)((?:\d+,)*\d+-(?:[一-龥（）()、,]+-)*"
                r"[一-龥]*?(?:苯基|萘基|吡啶基|呋喃基|噻吩基|环己基))")
R7 = re.compile(r'N-\((phenyl|methyl|ethyl|benzyl|naphthyl)\)')


def fix_pair(r):
    n, e = r.get('n', ''), r.get('e', '')
    notes = []
    # 取代前缀串末尾的连字符要去掉：2-氨基- + 吡啶 -> 2-氨基吡啶（中文前缀与环名之间不加连字符）
    n2 = R2.sub(lambda m: '(%s%s-%s-基)' % (m.group(1).rstrip('-'), m.group(3), m.group(2)), n)
    if n2 != n:
        notes.append('R2')
    n3 = R5.sub(lambda m: '(%s%s-%s-基)亚甲基' % (m.group(1), m.group(2), m.group(3)), n2)
    if n3 != n2:
        notes.append('R5')
    n4 = R4ZH.sub(lambda m: '-%s' % m.group(1), n3)
    if n4 != n3:
        notes.append('R4zh')
    n5 = R6.sub(lambda m: 'N-(%s)' % m.group(1), n4)
    if n5 != n4:
        notes.append('R6')
    n4 = n5
    e2 = R1.sub(lambda m: '%s-%s-yl' % (m.group(1)[:-1], m.group(2)), e)
    if e2 != e:
        notes.append('R1')
    e3 = R4EN.sub(lambda m: '-%s' % m.group(1), e2)
    if e3 != e2:
        notes.append('R4en')
    e4 = R7.sub(lambda m: 'N-%s' % m.group(1), e3)
    if e4 != e3:
        notes.append('R7')
    e3 = e4
    # R3 需要结构：只有中文名带「试剂名尾巴」时才重算，英文跟着一起改
    if R3ZH.search(n4):
        mol = Chem.MolFromSmiles(r.get('s', ''))
        subs = aryl_namer.aryl_of_nprime(mol) if mol is not None else None
        if subs:
            zh, en = aryl_namer.fmt(subs), aryl_namer.fmt(subs, False)
            n5 = R3ZH.sub(lambda m: "N'-(%s苯基)" % zh, n4)
            e5 = R3EN.sub(lambda m: "N'-(%sphenyl)" % en, e3)
            if n5 != n4 or e5 != e3:
                notes.append('R3')
            n4, e3 = n5, e5
    return n4, e3, notes


def invariants(rs):
    bad_e = len({r.get('e', '') for r in rs}) != len({r.get('s', '') for r in rs})
    zh, dup = {}, 0
    for r in rs:
        k, s = r.get('n', ''), r.get('s', '')
        if k in zh and zh[k] != s:
            dup += 1
        zh.setdefault(k, s)
    return bad_e, dup


def main(apply=False):
    man = json.loads(subprocess.run(['git', '-C', REPO, 'show',
                                     'HEAD:search/data/products.manifest.json'],
                                    capture_output=True, text=True, check=True).stdout)
    hits = collections.Counter()
    nrec = 0
    rolled, touched = [], []
    for sh in man['shards']:
        m = SHARD_RE.search(sh)
        if not m or int(m.group(1)) in SKIP:
            continue
        p = os.path.join(BASE, sh)
        d = json.load(open(p, encoding='utf-8'))
        bad0, dup0 = invariants(d)
        dirty = 0
        for r in d:
            n2, e2, notes = fix_pair(r)
            if n2 != r.get('n') or e2 != r.get('e'):
                dirty += 1
                r['_n'], r['_e'] = n2, e2
                for x in notes:
                    hits[x] += 1
        if not dirty:
            continue
        for r in d:
            if '_n' in r:
                r['n'], r['e'] = r.pop('_n'), r.pop('_e')
        bad1, dup1 = invariants(d)
        if (bad1 and not bad0) or dup1 > dup0:
            rolled.append((sh, dirty, bad0, bad1, dup0, dup1))
            print('%-22s dirty %d 回滚（英名非一一 %s->%s, 同名异构 %d->%d）'
                  % (sh, dirty, bad0, bad1, dup0, dup1))
            continue
        nrec += dirty
        touched.append(sh)
        print('%-22s dirty %d' % (sh, dirty))
        if apply:
            tmp = p + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump(d, f, ensure_ascii=False, separators=(',', ':'))
            os.replace(tmp, p)
            man['bytes'][man['shards'].index(sh)] = os.path.getsize(p)
    print('--- 命中 ---')
    for k, v in hits.most_common():
        print('  %-6s %d' % (k, v))
    print('改动记录 %d | 分片 %d | 回滚 %d' % (nrec, len(touched), len(rolled)))
    if apply:
        with open(os.path.join(BASE, 'products.manifest.json'), 'w', encoding='utf-8') as f:
            json.dump(man, f, ensure_ascii=False, separators=(',', ':'))
        print('manifest 已按 HEAD 基准同步（跳过 %d 片）' % len(SKIP))


if __name__ == '__main__':
    main('--apply' in sys.argv)
