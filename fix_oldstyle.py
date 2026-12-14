# -*- coding: utf-8 -*-
"""旧式杂芳基位次 → 规范位次（2026-12-05）

C  中文  <位次>-<杂芳环>基   ->  <杂芳环>-<位次>-基
      4-吡啶基 -> 吡啶-4-基     (2-氨基-4-吡啶基) -> (2-氨基吡啶-4-基)
      1-萘基   -> 萘-1-基       2-喹啉基 -> 喹啉-2-基
  英文 2-pyridinyl -> pyridin-2-yl
E  N'- 后直接跟位次缺方括号: N'-2-氟苯基 -> N'-(2-氟苯基)
  另: N'-3-氨基苯甲醛（试剂名漏进产物名） -> N'-(3-氨基苯基)

安全策略：
  * 纯字符串确定性替换，不动结构（s/code 一律不动）
  * 逐分片重命名后在片内自查「一名对应一结构」不变量，若变差整片回滚
  * 原子写 os.replace + 同步 manifest bytes
  * 幂等：再跑一次 0 改动
用法：python fix_oldstyle.py [--apply]
"""
import json, os, re, sys, collections

BASE = r'C:/Users/bc/cocrystal/search/data'

RING_ZH = ('吡啶|呋喃|噻吩|吡咯|嘧啶|哒嗪|吡嗪|噻唑|噁唑|异噁唑|咪唑|吡唑|三唑|四唑|'
           '吲哚|萘|喹啉|异喹啉|苯并呋喃|苯并噻吩|咔唑|吖啶')
# 只在「紧跟右括号/顿号/逗号/结尾」时替换。
# 后接「亚甲基」「苯基」「乙基」等的情况(约 6 千条)不在这里机械改：
#   4-吡啶基亚甲基 正解是 (吡啶-4-基)亚甲基，要连带补括号，属另一类结构判断。
# 前置的 '-' 一并吃掉：2-氨基-4-吡啶基 -> 2-氨基吡啶-4-基（中文取代前缀与环名之间不加连字符）
CZH = re.compile(r'-?(\d+)-(%s)基(?=[)\]），,、]|$)' % RING_ZH)

RING_EN = {'pyridin': 'pyridin', 'furan': 'furan', 'thiophen': 'thiophen',
           'pyrrol': 'pyrrol', 'pyrimidin': 'pyrimidin', 'pyridazin': 'pyridazin',
           'pyrazin': 'pyrazin', 'thiazol': 'thiazol', 'oxazol': 'oxazol',
           'isoxazol': 'isoxazol', 'imidazol': 'imidazol', 'pyrazol': 'pyrazol',
           'triazol': 'triazol', 'tetrazol': 'tetrazol', 'indol': 'indol',
           'naphthalen': 'naphthalen', 'quinolin': 'quinolin',
           'isoquinolin': 'isoquinolin', 'naphth': 'naphthalen'}
CEN = re.compile(r'-?(\d+)-(%s)yl(?=[)\]）\s,;:]|$)' % '|'.join(
    sorted(RING_EN, key=len, reverse=True)))

# N'- 后缺括号：位次 + 若干前缀 + 环基
NE_ZH = re.compile(r"N'-(?=\d)((?:\d+,)*\d+-(?:[一-龥（）()、,]+-)*[一-龥]*?"
                   r'(?:苯基|萘基|吡啶基|呋喃基|噻吩基))')
NE_EN = re.compile(r"N'-(?=\d)((?:\d+,)*\d+-(?:[a-z()]+-)*[a-z]*?"
                   r'(?:phenyl|naphthyl|pyridinyl|furanyl|thienyl))')
# 试剂名尾巴「N'-3-氨基苯甲醛」不做机械替换：
#   苯甲醛/苯甲酸 是两套不同的结构（醛 vs 酸），一律映射成「苯基」会把
#   两个不同结构压成同一个名字（products.350 上实测 363 对碰撞）。
#   这一族要按 SMILES 判官能团另做，见日志 §三嗪/哒嗪深层缺陷。


def fix_n(n):
    n = CZH.sub(lambda m: '%s-%s-基' % (m.group(2), m.group(1)), n)
    n = NE_ZH.sub(lambda m: "N'-(%s)" % m.group(1), n)
    return n


def fix_e(e):
    e = CEN.sub(lambda m: '%s-%s-yl' % (RING_EN[m.group(2)], m.group(1)), e)
    e = NE_EN.sub(lambda m: "N'-(%s)" % m.group(1), e)
    return e


def invariants(rs):
    """片内：英文名与结构一一对应、中文名不新增同名异构。"""
    bad_e = len({r.get('e', '') for r in rs}) != len({r.get('s', '') for r in rs})
    zh = {}
    dup_zh = 0
    for r in rs:
        k, s = r.get('n', ''), r.get('s', '')
        if k in zh and zh[k] != s:
            dup_zh += 1
        zh.setdefault(k, s)
    return bad_e, dup_zh


def main(apply=False):
    man = json.load(open(os.path.join(BASE, 'products.manifest.json'), encoding='utf-8'))
    hits = collections.Counter()
    nrec = 0
    rolled = []
    for sh in man['shards']:
        p = os.path.join(BASE, sh)
        d = json.load(open(p, encoding='utf-8'))
        bad_e0, dup_zh0 = invariants(d)
        dirty = 0
        for r in d:
            n, e = r.get('n', ''), r.get('e', '')
            n2, e2 = fix_n(n), fix_e(e)
            if n2 != n:
                hits['C-zh'] += 1
            if e2 != e:
                hits['C-en'] += 1
            if n2 != n or e2 != e:
                dirty += 1
                r['_n2'], r['_e2'] = n2, e2
        if not dirty:
            for r in d:
                r.pop('_n2', None); r.pop('_e2', None)
            continue
        # 试算不变量
        for r in d:
            if '_n2' in r:
                r['n'], r['e'] = r.pop('_n2'), r.pop('_e2')
        bad_e1, dup_zh1 = invariants(d)
        ok = (not bad_e1 or bad_e0) and dup_zh1 <= dup_zh0
        if not ok:
            rolled.append((sh, dirty, bad_e0, bad_e1, dup_zh0, dup_zh1))
            print('%-22s dirty %d 回滚（英名非一一 %s->%s, 同名异构 %d->%d）'
                  % (sh, dirty, bad_e0, bad_e1, dup_zh0, dup_zh1))
            # 重新加载原始内容
            d = json.load(open(p, encoding='utf-8'))
            continue
        nrec += dirty
        print('%-22s dirty %d' % (sh, dirty))
        if apply:
            tmp = p + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump(d, f, ensure_ascii=False, separators=(',', ':'))
            os.replace(tmp, p)
            man['bytes'][man['shards'].index(sh)] = os.path.getsize(p)
    print('--- 命中 ---')
    for k, v in hits.most_common():
        print('  %-8s %d' % (k, v))
    print('改动记录 %d | 回滚分片 %d' % (nrec, len(rolled)))
    if apply:
        with open(os.path.join(BASE, 'products.manifest.json'), 'w', encoding='utf-8') as f:
            json.dump(man, f, ensure_ascii=False, separators=(',', ':'))
        print('manifest 已同步')


if __name__ == '__main__':
    main('--apply' in sys.argv)
