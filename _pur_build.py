# -*- coding: utf-8 -*-
"""6-巯基嘌呤（CAS 6112-76-1）巯基点击产物库：结构搭建 + 命名 + 分子式质量平衡 + 编码。

用法
  python _pur_build.py --sample
  python _pur_build.py --all
"""
import collections
import json
import re
import sys
import time

sys.path.insert(0, r'C:/Users/bc/cocrystal')
sys.path.insert(0, r'C:/Users/bc/WorkBuddy/长沙共晶科技有限公司')
sys.path.insert(0, r'C:/Users/bc/WorkBuddy/长沙共晶科技有限公司/product_search_build')

from rdkit import Chem, RDLogger
from rdkit.Chem import rdMolDescriptors as D, Descriptors as Desc
RDLogger.DisableLog('rdApp.*')

import product_search_build.aggregate as A
import _pur_common as P

G = '嘌呤-6-硫醚（6-巯基嘌呤巯基点击）'
OUTJ = '_pur_rows.jsonl'

HAL = ('Cl', 'Br', 'I')


# ---------------------------------------------------------------- 分子式
def F(mol):
    return D.CalcMolFormula(mol)


def _parse(fml):
    d = {}
    for el, n in re.findall(r'([A-Z][a-z]?)(\d*)', fml):
        if el:
            d[el] = d.get(el, 0) + (int(n) if n else 1)
    return d


def _fmt(d):
    out = []
    for el in ('C', 'H'):
        if d.get(el):
            out.append((el, d[el]))
    for el in sorted(k for k in d if k not in ('C', 'H') and d[k]):
        out.append((el, d[el]))
    return ''.join(el + (str(n) if n > 1 else '') for el, n in out)


def expect(fmls, loss):
    acc = {}
    for f in fmls:
        for k, v in _parse(f).items():
            acc[k] = acc.get(k, 0) + v
    for k, v in loss.items():
        acc[k] = acc.get(k, 0) - v
        if acc[k] == 0:
            del acc[k]
    return _fmt(acc)


# ---------------------------------------------------------------- 骨架
def find_sh(m):
    for a in m.GetAtoms():
        if a.GetSymbol() == 'S' and a.GetDegree() == 1 and a.GetTotalNumHs() == 1:
            return a.GetIdx()
    return None


def _merge(pur, frag):
    rw = Chem.RWMol(pur)
    off = rw.GetNumAtoms()
    rw.InsertMol(frag)
    return rw, off


def add_ene(pur, frag, kind):
    """thiol-ene / thiol-yne：S 加到 H 较多的不饱和碳上（反马氏），另一碳补 H。"""
    s = find_sh(pur)
    assert s is not None, 'purine S-H not found'
    pick = None
    for b in frag.GetBonds():
        bt = b.GetBondType()
        if kind == 'yne' and bt != Chem.BondType.TRIPLE:
            continue
        if kind == 'ene' and bt != Chem.BondType.DOUBLE:
            continue
        i, j = b.GetBeginAtomIdx(), b.GetEndAtomIdx()
        ai, aj = frag.GetAtomWithIdx(i), frag.GetAtomWithIdx(j)
        if ai.GetSymbol() != 'C' or aj.GetSymbol() != 'C':
            continue
        hi, hj = ai.GetTotalNumHs(), aj.GetTotalNumHs()
        if hi == 0 and hj == 0:
            continue
        a, b_, ha, hb = (i, j, hi, hj) if hi > hj else (j, i, hj, hi)
        pick = (a, b_)
        break
    assert pick, 'no reactive unsaturation'
    ci, co = pick
    rw, off = _merge(pur, frag)
    rw.AddBond(s, off + ci, Chem.BondType.SINGLE)
    rw.GetBondBetweenAtoms(off + ci, off + co).SetBondType(
        Chem.BondType.SINGLE if kind == 'ene' else Chem.BondType.DOUBLE)
    m = rw.GetMol()
    Chem.SanitizeMol(m)
    Chem.AssignStereochemistry(m, cleanIt=True, force=True)
    return m, {}


def add_halide(pur, frag):
    """SN2：只认 sp3 碳上的卤素（苄位/α-卤代羰基/卤代烷），芳环卤素不在此列。"""
    s = find_sh(pur)
    assert s is not None
    cand, xsel = [], None
    for a in frag.GetAtoms():
        if a.GetSymbol() not in HAL or a.GetDegree() != 1:
            continue
        c = a.GetNeighbors()[0]
        if c.GetIsAromatic() or c.GetSymbol() != 'C':
            continue
        cand.append((c.GetIdx(), a.GetIdx(), a.GetSymbol()))
    assert len(cand) == 1, ('halide candidates', cand)
    ci, xi, x = cand[0]
    rw, off = _merge(pur, frag)
    rw.RemoveAtom(off + xi)
    # 删原子后片段内编号前移：被删原子排在锚碳之前时必须 -1
    rw.AddBond(s, off + ci - (1 if ci > xi else 0), Chem.BondType.SINGLE)
    m = rw.GetMol()
    Chem.SanitizeMol(m)
    return m, {'H': 1, x: 1}


def add_epoxide(pur, frag):
    """环氧开环：S 进攻 H 较多的环氧碳（位阻小），另一 C-O 键保留成羟基。"""
    s = find_sh(pur)
    assert s is not None
    ring = None
    for r in frag.GetRingInfo().AtomRings():
        if len(r) == 3 and sorted(frag.GetAtomWithIdx(i).GetSymbol() for i in r) == ['C', 'C', 'O']:
            ring = r
            break
    assert ring, 'no epoxide'
    o = [i for i in ring if frag.GetAtomWithIdx(i).GetSymbol() == 'O'][0]
    cs = sorted([i for i in ring if i != o],
                key=lambda i: -frag.GetAtomWithIdx(i).GetTotalNumHs())
    tgt = cs[0]
    rw, off = _merge(pur, frag)
    rw.RemoveBond(off + o, off + tgt)
    rw.AddBond(s, off + tgt, Chem.BondType.SINGLE)
    m = rw.GetMol()
    Chem.SanitizeMol(m)
    return m, {}


def add_snar(pur, frag):
    """SNAr：芳环 C-Cl 上的氯被硫氧取代，脱 HCl。"""
    s = find_sh(pur)
    assert s is not None
    cand = []
    for a in frag.GetAtoms():
        if a.GetSymbol() != 'Cl' or a.GetDegree() != 1:
            continue
        c = a.GetNeighbors()[0]
        if c.GetIsAromatic() and c.GetSymbol() == 'C':
            cand.append((c.GetIdx(), a.GetIdx()))
    assert len(cand) >= 1, 'no aromatic C-Cl'
    ci, xi = cand[0]
    rw, off = _merge(pur, frag)
    rw.RemoveAtom(off + xi)
    rw.AddBond(s, off + ci - (1 if ci > xi else 0), Chem.BondType.SINGLE)
    m = rw.GetMol()
    Chem.SanitizeMol(m)
    return m, {'H': 1, 'Cl': 1}


MODE = {'ene': add_ene, 'yne': add_ene, 'halide': add_halide,
        'epoxide': add_epoxide, 'snar': add_snar}


def main():
    t0 = time.time()
    sample = '--sample' in sys.argv
    full = '--all' in sys.argv

    pur = Chem.MolFromSmiles(P.PUR_SMI)
    assert pur is not None and F(pur) == P.PUR_F, F(pur)
    assert find_sh(pur) is not None

    rows, rej = [], []
    seen_smi = {}

    def add(mol, zh, en, src, mp):
        try:
            s = Chem.MolToSmiles(mol)
        except Exception as e:
            rej.append((zh, 'SMILES 生成失败 %s' % e))
            return
        f = F(mol)
        exp = expect([P.PUR_F, mp['f']], mp['loss'])
        if f != exp:
            rej.append((zh, '分子式 %s ≠ 预期 %s' % (f, exp)))
            return
        if s in seen_smi:
            rej.append((zh, '与 %s 同结构' % seen_smi[s]))
            return
        ik = A.inchikey_from_smiles(s)
        if not ik:
            rej.append((zh, 'InChIKey 失败'))
            return
        seen_smi[s] = zh
        rows.append({'ik': ik, 's': s, 'f': f, 'm': round(Desc.MolWt(mol), 2),
                     'n': zh, 'e': en, 'g': G, 'src_i': src,
                     'code': A.make_code(ik, zh, f), 'mode': mp['mode']})

    for cas, zh, en, smi, sz, se, mode in P.RECV:
        am = Chem.MolFromSmiles(smi)
        if am is None:
            rej.append((zh, '受体 SMILES 解析失败'))
            continue
        try:
            mol, loss = MODE[mode](pur, am, mode) if mode in ('ene', 'yne') else MODE[mode](pur, am)
        except Exception as e:
            rej.append((zh, '%s 搭建失败 %s' % (mode, e)))
            continue
        nz, ne = P.names(sz, se)
        add(mol, nz, ne, '%s + %s' % (P.PUR_CAS, cas or zh),
            {'f': F(am), 'loss': loss, 'mode': mode})

    print('候选受体 %d 个 -> 产物 %d 条 | 拒收 %d | %.1fs'
          % (len(P.RECV), len(rows), len(rej), time.time() - t0))
    for m, v in collections.Counter(r['mode'] for r in rows).most_common():
        print('   %3d  %s' % (v, m))
    for lab, key in (('英文名', 'e'), ('中文名', 'n')):
        d = collections.defaultdict(set)
        for r in rows:
            d[r[key]].add(r['s'])
        dup = [(k, len(v)) for k, v in d.items() if len(v) > 1]
        print('%s 重复（同名异构）%d 例%s' % (lab, len(dup), (' 例: ' + str(dup[:3])) if dup else ''))
    if rej:
        for r in rej[:15]:
            print('  REJECT', r[0], r[1])

    if sample:
        for r in rows[:3] + rows[-3:]:
            print('%-70s %s' % (r['n'], r['f']))
            print('   %s' % r['e'])
            print('   %s' % r['s'])

    if full:
        with open(OUTJ, 'w', encoding='utf-8', newline='') as f:
            for r in sorted(rows, key=lambda x: (x['mode'], x['n'], x['s'])):
                f.write(json.dumps(r, ensure_ascii=False) + '\n')
        print('写入 %s  %d 条' % (OUTJ, len(rows)))
    return 0


if __name__ == '__main__':
    sys.exit(main())
