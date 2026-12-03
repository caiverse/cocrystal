# -*- coding: utf-8 -*-
"""IUPAC 稠环外围编号计算器(仅 cata 稠合体系), 用于定分片 13 稠合饱和环的位标。

算法:
  ① 用 SSSR 环集求每条键属于几个环; 只属于 1 个环的键 = 外围键 -> 构成外围环。
  ② 稠合原子 = 度数(环内)>2 的原子; 碳稠合原子取"前一编号+a", 杂原子稠合原子取正常编号。
  ③ 枚举起点(须紧邻稠合原子)与方向, 按"杂原子位次最小(按元素字母序 N 先于 S)"取最优。
  ④ 单元测试: 对 imidazo[2,1-b][1,3]benzothiazole 应得到 咪唑碳=2,3 / 苯环=5,6,7,8。
"""
import itertools
from rdkit import Chem, RDLogger
RDLogger.DisableLog('rdApp.*')


def ring_bond_sets(m):
    ri = m.GetRingInfo()
    sets = []
    for r in ri.AtomRings():
        bs = set()
        for i in range(len(r)):
            a, b = r[i], r[(i + 1) % len(r)]
            bs.add((min(a, b), max(a, b)))
        sets.append(bs)
    return sets


def periphery(m, must_have=None):
    rs = ring_bond_sets(m)
    cnt = {}
    for bs in rs:
        for b in bs:
            cnt[b] = cnt.get(b, 0) + 1
    per = [b for b, c in cnt.items() if c == 1]
    if not per:
        return None
    # 只取包含 must_have 原子的那个连通分量(挂上去的苯基/取代基环是独立分量)
    adj = {}
    for a, b in per:
        adj.setdefault(a, []).append(b)
        adj.setdefault(b, []).append(a)
    if must_have is not None:
        seen, stack = {must_have}, [must_have]
        while stack:
            v = stack.pop()
            for w in adj.get(v, ()):
                if w not in seen:
                    seen.add(w); stack.append(w)
        adj = {a: [b for b in v if b in seen] for a, v in adj.items() if a in seen}
    if any(len(v) != 2 for v in adj.values()):
        return None            # 有桥, 本工具不处理
    start = min(adj)
    cyc, cur, prev = [start], adj[start][0], start
    while cur != start:
        cyc.append(cur)
        nxt = [x for x in adj[cur] if x != prev][0]
        prev, cur = cur, nxt
    if len(cyc) != len(adj):
        return None
    return cyc, set(adj)


def fusion_atoms(m, cyc):
    """环内度数 > 2 的原子"""
    ri = m.GetRingInfo()
    deg = {a: 0 for a in cyc}
    for r in ri.AtomRings():
        for i in range(len(r)):
            a, b = r[i], r[(i + 1) % len(r)]
            if (min(a, b), max(a, b)) not in [None]:
                pass
    # 用"该原子参与的环键数"近似环内度数: 环键数-1 即环内度数
    rb = {}
    for r in ri.AtomRings():
        for i in range(len(r)):
            a, b = r[i], r[(i + 1) % len(r)]
            rb.setdefault(a, set()).add((min(a, b), max(a, b)))
            rb.setdefault(b, set()).add((min(a, b), max(a, b)))
    return {a for a in cyc if len(rb.get(a, ())) > 2}


def numberings(m, cyc, fus):
    """生成所有 (起点idx, 方向) 的编号方案; 返回 dict 列表"""
    n = len(cyc)
    out = []
    for i in range(n):
        if cyc[(i - 1) % n] not in fus and cyc[(i + 1) % n] not in fus:
            continue                     # 起点须紧邻稠合原子
        if cyc[i] in fus:
            continue                     # 起点本身不能是稠合原子(否则出现 0a)
        for d in (1, -1):
            seq = [cyc[(i + d * k) % n] for k in range(n)]
            loc = {}
            num = 0
            for a in seq:
                if a in fus and m.GetAtomWithIdx(a).GetSymbol() == 'C':
                    loc[a] = '%da' % num      # 碳稠合原子: 前一编号+a
                else:
                    num += 1
                    loc[a] = str(num)
            out.append({'loc': loc, 'dir': d, 'start': i})
    return out


def score(m, plan):
    """杂原子位次集合, 按元素字母序(N 先于 O 先于 S)逐个比较; 再比稠合原子位次"""
    loc = plan['loc']
    hets = {}
    for a, l in loc.items():
        s = m.GetAtomWithIdx(a).GetSymbol()
        if s not in ('C', 'H'):
            hets.setdefault(s, []).append(int(''.join(ch for ch in l if ch.isdigit())))
    key = []
    for s in sorted(hets):
        key.append(tuple(sorted(hets[s])))
    fusk = []
    for a in plan['loc']:
        if a in plan.get('fus', ()) or loc[a].endswith('a'):
            fusk.append(int(''.join(ch for ch in loc[a] if ch.isdigit())))
    return (tuple(key), tuple(sorted(fusk)))


def numbering_for(m, must_have=None):
    r = periphery(m, must_have)
    if r is None:
        return None
    cyc, _ = r
    fus = fusion_atoms(m, cyc)
    plans = numberings(m, cyc, fus)
    if not plans:
        return None
    for p in plans:
        p['fus'] = fus
    plans.sort(key=lambda p: score(m, p))
    return plans[0], cyc, fus


def test_tricyclic():
    for smi, want in [
        ('c1ccc2sc3nc4ccccc4n3c2c1', None),
        ('COc1ccc2c(c1)sc1nc(-c3ccccc3)c(-c3ccccc3)n12',
         {'imid': (2, 3), 'benz': (5, 6, 7, 8), 'OMe': 7}),
    ]:
        m = Chem.MolFromSmiles(smi)
        if m is None:
            print('SMILES 无效', smi); continue
        Ss = [a.GetIdx() for a in m.GetAtoms() if a.GetSymbol() == 'S' and a.IsInRing()]
        res = numbering_for(m, Ss[0] if Ss else None)
        if res is None:
            print('无法计算', smi); continue
        plan, cyc, fus = res
        print('\n', smi)
        print('  外围原子数 %d | 稠合 %d' % (len(cyc), len(fus)))
        print('  编号:', {m.GetAtomWithIdx(a).GetSymbol() + str(a): l
                          for a, l in sorted(plan['loc'].items(), key=lambda x: int(''.join(c for c in x[1] if c.isdigit())))})


if __name__ == '__main__':
    test_tricyclic()
