# -*- coding: utf-8 -*-
"""从结构识别吲唑 4~7 位取代基，输出 {位次: 中文基名}。

做法：切断母核与取代基之间的键，把片段转成带 [*] 的 SMILES，再查表。
表里没有的片段原样返回 SMILES，便于人工补表。
"""
import re
from rdkit import Chem, RDLogger
RDLogger.DisableLog('rdApp.*')

CORE = Chem.MolFromSmarts('n1ncc2ccccc12')

# 片段 SMILES（带 [*] 连接点） → 中文基名。顺序：长串在前，避免 苯基 抢走 取代苯基
TABLE = [
    ('[#0]n1cncn1', '1H-1,2,4-三唑-1-基'),
    ('[#0]c1cn[nH]c1', '1H-吡唑-4-基'),
    ('[#0]c1ccn[nH]1', '1H-吡唑-3-基'),
    ('[#0]n1ccnn1', '1H-吡唑-1-基'),
    ('[#0]n1cccc1', '1H-吡咯-1-基'),
    ('[#0]c1nccs1', '噻唑-2-基'),
    ('[#0]c1ccco1', '呋喃-2-基'),
    ('[#0]c1cccs1', '噻吩-2-基'),
    ('[#0]c1ccc(cc1)S(=O)(=O)c1ccccc1', '苯磺酰基'),
    ('[#0]c1ccc(cc1)C(=O)OC', '甲氧羰基'),
    ('[#0]c1ccc(cc1)OC', '甲氧基苯基'),
    ('[#0]c1ccncc1', '吡啶-4-基'),
    ('[#0]c1cccnc1', '吡啶-3-基'),
    ('[#0]c1ccccn1', '吡啶-2-基'),
    ('[#0]n1ccnc1', '1H-咪唑-1-基'),
    ('[#0]n1cnnc1', '1H-1,2,4-三唑-1-基'),
    ('[#0]n1cccn1', '1H-吡唑-1-基'),
    ('[#0]c1cc[nH]n1', '1H-吡唑-4-基'),
    ('[#0]c1cc[nH]c1', '1H-吡咯-3-基'),
    ('[#0]n1ccccc1', '哌啶-1-基'),
    ('[#0]c1ccc2OCOc2c1', '3,4-亚甲基二氧基苯基'),
    ('[#0]c1ccc2c(c1)OCC2', '2,3-二氢苯并呋喃-5-基'),
    ('[#0]c1ccccc1', '苯基'),
    ('[#0]c1ccc(cc1)F', '4-氟苯基'),
    ('[#0]c1ccc(cc1)Cl', '4-氯苯基'),
    ('[#0]c1ccc(cc1)Br', '4-溴苯基'),
    ('[#0]c1ccc(cc1)C', '4-甲基苯基'),
    ('[#0]c1ccc(cc1)OC', '4-甲氧基苯基'),
    ('[#0]c1ccc(cc1)C#N', '4-氰基苯基'),
    ('[#0]C(F)(F)F', '三氟甲基'),
    ('[#0]C(=O)OC', '甲氧羰基'),
    ('[#0]C(=O)OCC', '乙氧羰基'),
    ('[#0]C(=O)C', '乙酰基'),
    ('[#0]C(=O)c1ccccc1', '苯甲酰基'),
    ('[#0]C#N', '氰基'),
    ('[#0][N+](=O)[O-]', '硝基'),
    ('[#0]S(=O)(=O)C', '甲磺酰基'),
    ('[#0]S(=O)(=O)c1ccccc1', '苯磺酰基'),
    ('[#0]Sc1ccccc1', '苯硫基'),
    ('[#0]SCCc1ccccc1', '苄硫基'),
    ('[#0]OCc1ccccc1', '苄氧基'),
    ('[#0]Oc1ccccc1', '苯氧基'),
    ('[#0]Oc1ccc(cc1)OC', '4-甲氧基苯氧基'),
    ('[#0]OC(C)=O', '乙酰氧基'),
    ('[#0]OCC', '乙氧基'),
    ('[#0]OC', '甲氧基'),
    ('[#0]O', '羟基'),
    ('[#0]N(C)C', '二甲氨基'),
    ('[#0]N', '氨基'),
    ('[#0]C=C', '乙烯基'),
    ('[#0]CC=C', '烯丙基'),
    ('[#0]C(C)(C)C', '叔丁基'),
    ('[#0]C(C)C', '异丙基'),
    ('[#0]CCC', '丙基'),
    ('[#0]CC', '乙基'),
    ('[#0]CO', '羟甲基'),
    ('[#0]C', '甲基'),
    ('[#0]SC', '甲硫基'),
    ('[#0]S', '巯基'),
    ('[#0]F', '氟'),
    ('[#0]Cl', '氯'),
    ('[#0]Br', '溴'),
    ('[#0]I', '碘'),
]
COMPILED = [(Chem.MolFromSmarts(s), zh) for s, zh in TABLE if Chem.MolFromSmarts(s)]


def core_positions(mol):
    """返回 ({4..7: atomIdx}, 母核全部 9 个原子)"""
    mt = mol.GetSubstructMatch(CORE)
    if not mt:
        return None, None
    return {k: mt[k] for k in range(4, 8)}, set(mt)


def frag_of(mol, core_atoms, ring_idx, sub_idx):
    """取取代基片段，返回带 [*] 的规范 SMILES

    ★ 必须先 kekulize 再切键：直接切芳香 N/O 上的键会让芳环无法 kekulize，
      SanitizeMol 抛 'Can't kekulize mol'，导致所有片段返回 None（静默全失效）。
    """
    em = Chem.RWMol(mol)
    try:
        Chem.Kekulize(em, clearAromaticFlags=True)
    except Exception:
        pass
    dummy = em.AddAtom(Chem.Atom(0))
    em.AddBond(dummy, sub_idx, Chem.BondType.SINGLE)
    em.RemoveBond(ring_idx, sub_idx)
    frag = em.GetMol()
    try:
        Chem.SanitizeMol(frag)
    except Exception:
        return None
    pieces = Chem.GetMolFrags(frag, asMols=True, sanitizeFrags=False)
    for p in pieces:
        if any(a.GetAtomicNum() == 0 for a in p.GetAtoms()):
            try:
                return Chem.MolToSmiles(p)
            except Exception:
                return None
    return None


def identify(mol):
    """返回 ({4..7: 中文基名 or None}, 未识别片段列表)"""
    pos, core_set = core_positions(mol)
    if pos is None:
        return None, ['无吲唑母核']
    out, unknown = {}, []
    for p, idx in pos.items():
        atom = mol.GetAtomWithIdx(idx)
        subs = [n for n in atom.GetNeighbors() if n.GetIdx() not in core_set]
        if not subs:
            continue
        names = []
        for s in subs:
            fs = frag_of(mol, core_set, idx, s.GetIdx())
            if fs is None:
                names.append('?')
                unknown.append('fragfail')
                continue
            fm = Chem.MolFromSmiles(fs)
            hit = None
            if fm is not None:
                for q, zh in COMPILED:
                    if fm.HasSubstructMatch(q):
                        hit = zh
                        break
            if hit is None:
                hit = fs
                unknown.append(fs)
            names.append(hit)
        out[p] = ''.join(names)
    return out, unknown


if __name__ == '__main__':
    import json, sys, collections
    d = json.load(open('search/data/products.107.json', encoding='utf-8'))
    ok = bad = core_fail = 0
    unk = collections.Counter()
    mism = []
    for r in d[:1500]:
        m = Chem.MolFromSmiles(r['s'])
        if m is None:
            continue
        got, unknown = identify(m)
        if got is None:
            core_fail += 1
            continue
        for u in unknown:
            unk[u] += 1
        # 与名字对比：名字里的位次-取代基
        body = r['n'][:-len('-1H-吲唑')] if r['n'].endswith('-1H-吲唑') else r['n']
        # 只取 1 位之前的前缀，避免把 1 位取代基里的位标当成环上位次
        depth = 0
        for i, ch in enumerate(body):
            if ch in '([':
                depth += 1
            elif ch in ')]':
                depth -= 1
            elif depth == 0 and body.startswith('-1-', i):
                body = body[:i]
                break
        else:
            body = ''  # 整个都是 1-位部分，环上无取代基
        claim = {}
        for mm in re.finditer(r'([4567])-(\([^)]*\)|\[[^\]]*\]|[^\u0000-\u007f0-9-]+)', body):
            claim[int(mm.group(1))] = mm.group(2)
        if claim == got:
            ok += 1
        else:
            bad += 1
            if len(mism) < 10:
                mism.append((r['n'], got))
    print('一致 %d | 不一致 %d | 母核失败 %d' % (ok, bad, core_fail))
    print('未识别片段 top10:', unk.most_common(10))
    for n, g in mism:
        print('  名字:', n)
        print('  识别:', g)
