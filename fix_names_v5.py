# -*- coding: utf-8 -*-
"""第五批：亚甲基名里混进的试剂名（2026-12-05）

两类：
A  `(3-乙氧基-4-羟基苯基醛)亚甲基`  ->  `(3-乙氧基-4-羟基苯基)亚甲基`   多一个「醛」
B  `1-萘甲醛亚甲基` / `6-甲基吡啶甲醛亚甲基`  ->  `(萘-1-基)亚甲基` / `(6-甲基吡啶-2-基)亚甲基`
   旧名把试剂名（萘甲醛=萘醛）直接搬进产物名。产物是亚胺 Ar-CH=N-，芳基要写成 yl。

B 的位次来源：
  * 前缀末尾是裸位次（1-萘甲醛 / 9-蒽甲醛 / 2-羟基-1-萘甲醛）→ 该位次就是连接点
  * 前缀是「位次-取代基」（6-甲基吡啶甲醛）→ 连接点必须从 SMILES 算：
    以环上各杂原子（碳环则以连接碳）为 1 号，两个走向都试，取「取代基位次集合
    与旧名前缀完全一致」的那个走向，连接点即该走向下连接碳的位次。
  * 对不上就跳过，不出半成品名。
用法：python fix_names_v5.py [--apply]
"""
import json, os, re, subprocess, sys, collections

from rdkit import Chem, RDLogger
RDLogger.DisableLog('rdApp.*')

BASE = 'C:/Users/bc/cocrystal/search/data'
REPO = 'C:/Users/bc/cocrystal'
SHARD_RE = re.compile(r'products\.(\d+)\.json$')

RING_ZH = ('吡啶|吡嗪|嘧啶|哒嗪|三嗪|吡咯|咪唑|吡唑|三唑|四唑|噁唑|异噁唑|噻唑|噻吩|呋喃|'
           '萘|蒽|菲|芘|芴|喹啉|异喹啉|吖啶')
# A：多一个「醛」
RA = re.compile(r'(苯基)醛\)(?=亚甲基)')
# B1：前缀 + 裸位次 + 环名 + 甲醛 —— 该位次就是连接点，不用查结构
RB1 = re.compile(r'((?:\d+(?:,\d+)?-[^()（）\[\]\d\-]{1,10}-)*)([\d,]+)-(%s)甲醛(?=亚甲基)' % RING_ZH)
# B2：前缀（含取代基）+ 环名 + 甲醛 —— 连接点必须查结构
RB2 = re.compile(r'((?:\d+(?:,\d+)?-[^()（）\[\]\d\-]{1,10})+)(%s)甲醛(?=亚甲基)' % RING_ZH)

SUB_SMARTS = [
    ('[F]', '氟', 'fluoro'), ('[Cl]', '氯', 'chloro'), ('[Br]', '溴', 'bromo'), ('[I]', '碘', 'iodo'),
]


def sub_name(mol, a):
    s, i = a.GetSymbol(), a.GetIdx()
    if s in ('F', 'Cl', 'Br', 'I'):
        return {'F': ('氟', 'fluoro'), 'Cl': ('氯', 'chloro'),
                'Br': ('溴', 'bromo'), 'I': ('碘', 'iodo')}[s]
    if s == 'O':
        cs = [n for n in a.GetNeighbors() if n.GetSymbol() == 'C' and not n.GetIsAromatic()]
        if a.GetDegree() == 1 and a.GetTotalNumHs() == 1:
            return ('羟基', 'hydroxy')
        if len(cs) == 1:
            c = cs[0]
            nH = c.GetTotalNumHs()
            return ('甲氧基', 'methoxy') if nH == 3 else (
                ('乙氧基', 'ethoxy') if nH == 2 else None)
        return None
    if s == 'N':
        if a.GetTotalNumHs() == 2 and a.GetDegree() == 1:
            return ('氨基', 'amino')
        os_ = [n for n in a.GetNeighbors() if n.GetSymbol() == 'O']
        if len(os_) == 2:
            return ('硝基', 'nitro')
        return None
    if s == 'C':
        nbs = list(a.GetNeighbors())
        if any(n.GetSymbol() == 'N' and
               mol.GetBondBetweenAtoms(i, n.GetIdx()).GetBondTypeAsDouble() == 3.0 for n in nbs):
            return ('氰基', 'cyano')
        os_ = [n for n in nbs if n.GetSymbol() == 'O']
        if os_:
            dbl = [n for n in os_
                   if mol.GetBondBetweenAtoms(i, n.GetIdx()).GetBondTypeAsDouble() == 2.0]
            if dbl and a.GetTotalNumHs() == 1:
                return ('甲酰基', 'formyl')
            if dbl and any(n.GetTotalNumHs() >= 1 for n in os_ if n not in dbl):
                return ('羧基', 'carboxy')
            return None
        fs = [n for n in nbs if n.GetSymbol() == 'F']
        if len(fs) == 3:
            return ('三氟甲基', 'trifluoromethyl')
        if a.GetTotalNumHs() == 3 and a.GetDegree() == 1:
            return ('甲基', 'methyl')
        if a.GetTotalNumHs() == 2 and a.GetDegree() == 1:
            g = [n for n in nbs if n.GetSymbol() == 'C']
            if g and g[0].GetTotalNumHs() == 3:
                return ('乙基', 'ethyl')
        return None
    return None


def ring_maps(mol, ring, attach):
    """返回 [(位次dict, 连接点loc)]。碳环以连接碳为 1；杂环以各杂原子为 1。"""
    nb = {a: [n.GetIdx() for n in mol.GetAtomWithIdx(a).GetNeighbors() if n.GetIdx() in ring]
          for a in ring}
    hetero = [a for a in ring if mol.GetAtomWithIdx(a).GetSymbol() != 'C']
    origins = hetero or [attach]
    out = []
    for o in origins:
        for first in nb[o]:
            order, prev, cur = [o, first], o, first
            while len(order) < len(ring):
                nxt = [x for x in nb[cur] if x != prev]
                if not nxt:
                    break
                prev, cur = cur, nxt[0]
                order.append(cur)
            if len(order) == len(ring):
                m = {a: k + 1 for k, a in enumerate(order)}
                out.append((m, m[attach]))
    return out


def imine_aryl(mol):
    """亚胺 Ar-CH=N- 上那个芳环：返回 (ring, attach)。"""
    ri = mol.GetRingInfo()
    for at in mol.GetAtoms():
        if at.GetSymbol() != 'N':
            continue
        for c in at.GetNeighbors():
            b = mol.GetBondBetweenAtoms(at.GetIdx(), c.GetIdx())
            if b.GetBondTypeAsDouble() != 2.0 or c.GetSymbol() != 'C':
                continue
            ar = [n for n in c.GetNeighbors() if n.GetIsAromatic()]
            if not ar:
                continue
            attach = ar[0].GetIdx()
            for r in ri.AtomRings():
                if attach in r and len(r) >= 6 and \
                        all(mol.GetAtomWithIdx(i).GetIsAromatic() for i in r):
                    return set(r), attach, c.GetIdx()
    return None, None, None


def resolve_attach(mol, ring_name, prefixes, want):
    """用 SMILES 求连接点：两个走向里取「取代基位次集合 == 旧名前缀集合」的那个。"""
    ring, attach, cidx = imine_aryl(mol)
    if ring is None:
        return None
    subs = {}
    for i in ring:
        for n in mol.GetAtomWithIdx(i).GetNeighbors():
            if n.GetIdx() in ring or n.GetIdx() == cidx:
                continue
            c = sub_name(mol, n)
            if c is None:
                return None          # 有认不出的取代基，整体放弃
            subs[i] = c
    for m, loc in ring_maps(mol, ring, attach):
        got = {m[i]: c for i, c in subs.items()}
        if set(got) == want:
            return loc, got
    return None


def main(apply=False):
    man = json.loads(subprocess.run(['git', '-C', REPO, 'show',
                                     'HEAD:search/data/products.manifest.json'],
                                    capture_output=True, text=True, check=True).stdout)
    hits = collections.Counter()
    nrec = 0
    skipped = []
    for sh in man['shards']:
        if not SHARD_RE.search(sh):
            continue
        p = os.path.join(BASE, sh)
        d = json.load(open(p, encoding='utf-8'))
        dirty = 0
        for r in d:
            n = r.get('n', '')
            n2 = RA.sub(lambda m: '%s)' % m.group(1), n)
            if n2 != n:
                hits['A'] += 1

            n3 = RB1.sub(lambda m: '(%s%s-%s-基)' % (m.group(1).rstrip('-'), m.group(3), m.group(2)), n2)
            if n3 != n2:
                hits['B-bare'] += 1

            def repl(m):
                prefixes, ring = m.group(1), m.group(2)
                locs = {int(x) for x in re.findall(r'(\d+)-', prefixes)}
                mol = Chem.MolFromSmiles(r.get('s', ''))
                if mol is None:
                    return m.group(0)
                res = resolve_attach(mol, ring, prefixes, locs)
                if not res:
                    skipped.append((sh, n[:90]))
                    return m.group(0)
                loc, got = res
                body = '-'.join('%d-%s' % (k, v[0]) for k, v in sorted(got.items()))
                hits['B-smiles'] += 1
                return '(%s%s-%d-基)' % (body, ring, loc)

            n4 = RB2.sub(repl, n3)
            if n4 != r.get('n'):
                dirty += 1
                r['_n'] = n4
        if not dirty:
            continue
        for r in d:
            if '_n' in r:
                r['n'] = r.pop('_n')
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
    print('改动记录 %d | 跳过 %d' % (nrec, len(skipped)))
    for s in skipped[:8]:
        print('   SKIP', s[0], s[1])
    if apply:
        with open(os.path.join(BASE, 'products.manifest.json'), 'w', encoding='utf-8') as f:
            json.dump(man, f, ensure_ascii=False, separators=(',', ':'))
        print('manifest 已同步')


if __name__ == '__main__':
    main('--apply' in sys.argv)
