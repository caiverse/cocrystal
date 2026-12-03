# -*- coding: utf-8 -*-
"""吲唑库定名表：取代基片段 SMILES → (中文基名, 英文基名)。

全部由结构认出，名字不再从旧名文本继承。
片段一律为切断一个键后接 dummy 的规范 SMILES（dummy 写作 *）。
"""
import re
import collections
from rdkit import Chem, RDLogger

RDLogger.DisableLog('rdApp.*')

CORE = Chem.MolFromSmarts('n1ncc2ccccc12')
SUFCN = '-1H-吲唑'
SUFEN = '-1H-indazole'
SUFCN2 = '-2H-吲唑'
SUFEN2 = '-2H-indazole'

# 环上（4~7 位）取代基
RING = {
    '*OC': ('甲氧基', 'methoxy'),
    '*O': ('羟基', 'hydroxy'),
    '*F': ('氟', 'fluoro'),
    '*C': ('甲基', 'methyl'),
    '*Cl': ('氯', 'chloro'),
    '*Br': ('溴', 'bromo'),
    '*[N+](=O)[O-]': ('硝基', 'nitro'),
    '*N': ('氨基', 'amino'),
    '*OCC': ('乙氧基', 'ethoxy'),
    '*I': ('碘', 'iodo'),
    '*S(=O)(=O)O': ('磺基', 'sulfo'),
    '*CC': ('乙基', 'ethyl'),
    '*OCc1ccccc1': ('苄氧基', 'benzyloxy'),
    '*CCC': ('丙基', 'propyl'),
    '*C(C)C': ('异丙基', 'isopropyl'),
    '*C(C)(C)C': ('叔丁基', 'tert-butyl'),
    '*C#N': ('氰基', 'cyano'),
    '*C(F)(F)F': ('三氟甲基', 'trifluoromethyl'),
    '*C=C': ('乙烯基', 'vinyl'),
    '*CC=C': ('烯丙基', 'allyl'),
    '*c1ccccc1': ('苯基', 'phenyl'),
    '*C(=O)OC': ('甲氧羰基', 'methoxycarbonyl'),
    '*N(C)C': ('二甲氨基', 'dimethylamino'),
    '*Oc1ccccc1': ('苯氧基', 'phenoxy'),
    '*OC(C)=O': ('乙酰氧基', 'acetoxy'),
    '*SCC': ('乙硫基', 'ethylsulfanyl'),
    '*S': ('巯基', 'sulfanyl'),
    '*c1ccncc1': ('吡啶-4-基', 'pyridin-4-yl'),
    '*CO': ('羟甲基', 'hydroxymethyl'),
    '*Sc1ccccc1': ('苯硫基', 'phenylsulfanyl'),
    '*n1cccn1': ('1H-吡唑-1-基', '1H-pyrazol-1-yl'),
    '*c1ccc(F)cc1': ('4-氟苯基', '4-fluorophenyl'),
    '*c1ccc(Cl)cc1': ('4-氯苯基', '4-chlorophenyl'),
    '*S(C)(=O)=O': ('甲磺酰基', 'methanesulfonyl'),
    '*n1cncn1': ('1H-1,2,4-三唑-1-基', '1H-1,2,4-triazol-1-yl'),
    '*c1cn[nH]c1': ('1H-吡唑-4-基', '1H-pyrazol-4-yl'),
    '*c1ccc2c(c1)CCO2': ('2,3-二氢苯并呋喃-5-基', '2,3-dihydro-1-benzofuran-5-yl'),
    '*c1ccc2c(c1)OCO2': ('1,3-苯并二氧杂环戊烯-5-基', '2H-1,3-benzodioxol-5-yl'),
    '*N1CCCCC1': ('哌啶-1-基', 'piperidin-1-yl'),
    '*SCc1ccccc1': ('苄硫基', 'benzylsulfanyl'),
    '*CC(=O)OCC': ('2-乙氧基-2-氧代乙基', '2-ethoxy-2-oxoethyl'),
    '*C(=O)OCC': ('乙氧羰基', 'ethoxycarbonyl'),
    '*C(=O)OC(C)(C)C': ('叔丁氧羰基', 'tert-butoxycarbonyl'),
    '*Oc1ccc(OC)cc1': ('4-甲氧基苯氧基', '4-methoxyphenoxy'),
    '*S(=O)(=O)c1ccccc1': ('苯磺酰基', 'benzenesulfonyl'),
    '*c1nccs1': ('噻唑-2-基', '1,3-thiazol-2-yl'),
    '*c1nc2ccccc2s1': ('1,3-苯并噻唑-2-基', '1,3-benzothiazol-2-yl'),
    '*n1ccnn1': ('1H-1,2,3-三唑-1-基', '1H-1,2,3-triazol-1-yl'),
    '*n1cccc1': ('1H-吡咯-1-基', '1H-pyrrol-1-yl'),
    '*c1ccn[nH]1': ('1H-吡唑-5-基', '1H-pyrazol-5-yl'),
    '*OCc1ccccn1': ('吡啶-2-基甲氧基', 'pyridin-2-ylmethoxy'),
    '*c1ccnc(N)c1': ('2-氨基吡啶-4-基', '2-aminopyridin-4-yl'),
    '*c1cccnc1OC': ('2-甲氧基吡啶-3-基', '2-methoxypyridin-3-yl'),
    '*N1CCN(C)CC1': ('4-甲基哌嗪-1-基', '4-methylpiperazin-1-yl'),
    '*c1ccc(OC)cc1': ('4-甲氧基苯基', '4-methoxyphenyl'),
    '*c1ccc(SC)cc1': ('4-甲硫基苯基', '4-methylsulfanylphenyl'),
    '*Oc1ccc([N+](=O)[O-])cc1': ('4-硝基苯氧基', '4-nitrophenoxy'),
    '*N1CCC(O)CC1': ('4-羟基哌啶-1-基', '4-hydroxypiperidin-1-yl'),
    '*c1ccc(O)cc1': ('4-羟基苯基', '4-hydroxyphenyl'),
    '*c1cccc(C)n1': ('6-甲基吡啶-2-基', '6-methylpyridin-2-yl'),
    '*c1ccccn1': ('吡啶-2-基', 'pyridin-2-yl'),
    '*c1cccnc1': ('吡啶-3-基', 'pyridin-3-yl'),
    '*Cc1ccncc1': ('(吡啶-4-基)甲基', '(pyridin-4-yl)methyl'),
    '*c1ccco1': ('呋喃-2-基', 'furan-2-yl'),
    '*OCCc1ccccc1': ('2-苯基乙氧基', '2-phenylethoxy'),
    '*c1cccc(OC)c1': ('3-甲氧基苯基', '3-methoxyphenyl'),
    '*c1ccc([N+](=O)[O-])cc1': ('4-硝基苯基', '4-nitrophenyl'),
    '*CCN': ('2-氨基乙基', '2-aminoethyl'),
    '*CCBr': ('2-溴乙基', '2-bromoethyl'),
    '*CCOC': ('2-甲氧基乙基', '2-methoxyethyl'),
    '*CCO': ('2-羟乙基', '2-hydroxyethyl'),
    '*N(CC)CC': ('二乙氨基', 'diethylamino'),
    '*N(C)CC': ('乙基甲氨基', 'ethyl(methyl)amino'),
    '*NC': ('甲氨基', 'methylamino'),
    '*C(C)=O': ('乙酰基', 'acetyl'),
    '*Nc1ccccc1': ('苯氨基', 'anilino'),
    '*n1ccnc1': ('1H-咪唑-1-基', '1H-imidazol-1-yl'),
}

# 1 位取代基（来自肼原料，全部由结构认出）
N1 = {
    '*C1CCCCC1': ('环己基', 'cyclohexyl'),
    '*c1ccc2ncccc2c1': ('喹啉-6-基', 'quinolin-6-yl'),
    '*Cc1ccc(F)cc1': ('(4-氟苯基)甲基', '(4-fluorophenyl)methyl'),
    '*Cc1ccccc1': ('苄基', 'benzyl'),
    '*c1ccc(Cl)cc1': ('4-氯苯基', '4-chlorophenyl'),
    '*c1ccc(C)c(Br)c1': ('3-溴-4-甲基苯基', '3-bromo-4-methylphenyl'),
    '*c1cccc(F)c1Cl': ('2-氯-3-氟苯基', '2-chloro-3-fluorophenyl'),
    '*c1ccc(C(C)C)cc1': ('4-异丙基苯基', '4-propan-2-ylphenyl'),
    '*Cc1ccccc1F': ('(2-氟苯基)甲基', '(2-fluorophenyl)methyl'),
    '*c1ccc(C(C)(C)C)cc1': ('4-叔丁基苯基', '4-tert-butylphenyl'),
    '*c1ccc(Cl)c(Cl)c1': ('3,4-二氯苯基', '3,4-dichlorophenyl'),
    '*c1ccc(C(=O)O)cn1': ('5-羧基吡啶-2-基', '5-carboxypyridin-2-yl'),
    '*c1cccc(OC(F)(F)F)c1': ('3-(三氟甲氧基)苯基', '3-(trifluoromethoxy)phenyl'),
    '*c1ccc(OC(F)(F)F)cc1': ('4-(三氟甲氧基)苯基', '4-(trifluoromethoxy)phenyl'),
    '*c1ccccc1OC(F)(F)F': ('2-(三氟甲氧基)苯基', '2-(trifluoromethoxy)phenyl'),
    '*c1cc(F)cc(F)c1': ('3,5-二氟苯基', '3,5-difluorophenyl'),
    '*c1nc2ccccc2o1': ('1,3-苯并噁唑-2-基', '1,3-benzoxazol-2-yl'),
    '*c1ncccc1[N+](=O)[O-]': ('3-硝基吡啶-2-基', '3-nitropyridin-2-yl'),
    '*S(=O)(=O)c1ccc(C)cc1': ('4-甲基苯磺酰基', '4-methylbenzenesulfonyl'),
    '*c1nc(OC)ncc1F': ('5-氟-2-甲氧基嘧啶-4-基', '5-fluoro-2-methoxypyrimidin-4-yl'),
    '*c1ccc(Cl)nn1': ('6-氯哒嗪-3-基', '6-chloropyridazin-3-yl'),
    '*c1cc(F)ccc1F': ('2,5-二氟苯基', '2,5-difluorophenyl'),
    '*c1ccc(F)c(Cl)c1': ('3-氯-4-氟苯基', '3-chloro-4-fluorophenyl'),
    '*c1ccccc1OC': ('2-甲氧基苯基', '2-methoxyphenyl'),
    '*c1ccccc1CC': ('2-乙基苯基', '2-ethylphenyl'),
    '*S(=O)(=O)c1ccc(OC)cc1': ('4-甲氧基苯磺酰基', '4-methoxybenzenesulfonyl'),
    '*c1ccc(OC)cc1': ('4-甲氧基苯基', '4-methoxyphenyl'),
    '*c1nccc(C(F)(F)F)n1': ('4-(三氟甲基)嘧啶-2-基', '4-(trifluoromethyl)pyrimidin-2-yl'),
    '*Cc1ccc(OC)cc1': ('(4-甲氧基苯基)甲基', '(4-methoxyphenyl)methyl'),
    '*c1ccncc1': ('吡啶-4-基', 'pyridin-4-yl'),
    '*c1cc(Br)ccc1F': ('5-溴-2-氟苯基', '5-bromo-2-fluorophenyl'),
    '*c1cccc(Cl)c1Cl': ('2,3-二氯苯基', '2,3-dichlorophenyl'),
    '*c1cccc2ccccc12': ('萘-1-基', 'naphthalen-1-yl'),
    '*c1ccc2ccccc2c1': ('萘-2-基', 'naphthalen-2-yl'),
    '*c1ccc(C)cc1Cl': ('2-氯-4-甲基苯基', '2-chloro-4-methylphenyl'),
    '*c1ncccc1Cl': ('3-氯吡啶-2-基', '3-chloropyridin-2-yl'),
    '*c1cccc(Cl)c1': ('3-氯苯基', '3-chlorophenyl'),
    '*c1ccnc2cc(Cl)ccc12': ('7-氯喹啉-4-基', '7-chloroquinolin-4-yl'),
    '*c1nc(C)cc(C)n1': ('4,6-二甲基嘧啶-2-基', '4,6-dimethylpyrimidin-2-yl'),
    '*c1c(C)cc(C)cc1C': ('2,4,6-三甲基苯基', '2,4,6-trimethylphenyl'),
    '*c1c(C)cccc1C': ('2,6-二甲基苯基', '2,6-dimethylphenyl'),
    '*c1cccc(Br)n1': ('6-溴吡啶-2-基', '6-bromopyridin-2-yl'),
    '*c1ccc(Cl)cn1': ('5-氯吡啶-2-基', '5-chloropyridin-2-yl'),
    '*c1c(Cl)cc(Cl)cc1Cl': ('2,4,6-三氯苯基', '2,4,6-trichlorophenyl'),
    '*c1cccc(Br)c1': ('3-溴苯基', '3-bromophenyl'),
    '*c1c(F)c(F)c(Br)c(F)c1F': ('4-溴-2,3,5,6-四氟苯基', '4-bromo-2,3,5,6-tetrafluorophenyl'),
    '*c1ccc(C#N)cc1': ('4-氰基苯基', '4-cyanophenyl'),
    '*c1cccc(C#N)c1': ('3-氰基苯基', '3-cyanophenyl'),
    '*c1ccc(C(F)(F)F)cc1': ('4-(三氟甲基)苯基', '4-(trifluoromethyl)phenyl'),
    '*c1ccccc1F': ('2-氟苯基', '2-fluorophenyl'),
    '*c1cccc(F)c1': ('3-氟苯基', '3-fluorophenyl'),
    '*c1cc(=O)[nH]cn1': ('6-氧代-1,6-二氢嘧啶-4-基', '6-oxo-1,6-dihydropyrimidin-4-yl'),
    '*c1nncc2ccccc12': ('酞嗪-1-基', 'phthalazin-1-yl'),
    '*c1cccc(C(F)(F)F)c1': ('3-(三氟甲基)苯基', '3-(trifluoromethyl)phenyl'),
    '*c1ccccc1C(F)(F)F': ('2-(三氟甲基)苯基', '2-(trifluoromethyl)phenyl'),
    '*c1cc(F)ccc1C': ('5-氟-2-甲基苯基', '5-fluoro-2-methylphenyl'),
    '*c1ccncc1[N+](=O)[O-]': ('3-硝基吡啶-4-基', '3-nitropyridin-4-yl'),
    '*c1cccnc1': ('吡啶-3-基', 'pyridin-3-yl'),
    '*c1ccc(F)cc1': ('4-氟苯基', '4-fluorophenyl'),
    '*c1cccc(C(=O)O)c1': ('3-羧基苯基', '3-carboxyphenyl'),
    '*c1cccc(OC)c1': ('3-甲氧基苯基', '3-methoxyphenyl'),
    '*c1cc(Cl)cc(Cl)c1': ('3,5-二氯苯基', '3,5-dichlorophenyl'),
    '*c1ccc(F)c(F)c1': ('3,4-二氟苯基', '3,4-difluorophenyl'),
    '*c1ccccc1Cl': ('2-氯苯基', '2-chlorophenyl'),
    '*c1ccc(Br)cc1': ('4-溴苯基', '4-bromophenyl'),
    '*c1ccc(S(N)(=O)=O)cc1': ('4-氨磺酰基苯基', '4-sulfamoylphenyl'),
    '*c1ccccn1': ('吡啶-2-基', 'pyridin-2-yl'),
    '*c1ccc(C)cn1': ('5-甲基吡啶-2-基', '5-methylpyridin-2-yl'),
    '*c1ccc(F)cc1Cl': ('2-氯-4-氟苯基', '2-chloro-4-fluorophenyl'),
    '*c1cc(C(F)(F)F)cc(C(F)(F)F)c1': ('3,5-双(三氟甲基)苯基', '3,5-bis(trifluoromethyl)phenyl'),
    '*c1ccc(Br)cc1F': ('4-溴-2-氟苯基', '4-bromo-2-fluorophenyl'),
    '*c1cc(F)ccc1Cl': ('2-氯-5-氟苯基', '2-chloro-5-fluorophenyl'),
    '*c1c(F)cccc1F': ('2,6-二氟苯基', '2,6-difluorophenyl'),
    '*c1ccccc1Br': ('2-溴苯基', '2-bromophenyl'),
    '*c1cc(Cl)ccc1Cl': ('2,5-二氯苯基', '2,5-dichlorophenyl'),
    '*c1c(Cl)cccc1Cl': ('2,6-二氯苯基', '2,6-dichlorophenyl'),
    '*c1ccc(F)cc1F': ('2,4-二氟苯基', '2,4-difluorophenyl'),
    '*c1cccc(Cl)c1F': ('3-氯-2-氟苯基', '3-chloro-2-fluorophenyl'),
    '*c1cccc(Cl)n1': ('6-氯吡啶-2-基', '6-chloropyridin-2-yl'),
    '*c1ccc(OCc2ccccc2)cc1': ('4-苄氧基苯基', '4-benzyloxyphenyl'),
    '*c1c(F)cccc1Cl': ('2-氯-6-氟苯基', '2-chloro-6-fluorophenyl'),
    '*c1cc(Cl)ccc1F': ('5-氯-2-氟苯基', '5-chloro-2-fluorophenyl'),
    '*c1ccc(CC)cc1': ('4-乙基苯基', '4-ethylphenyl'),
    '*c1cc(Cl)ccc1C': ('5-氯-2-甲基苯基', '5-chloro-2-methylphenyl'),
    '*c1ccc(Cl)cc1Cl': ('2,4-二氯苯基', '2,4-dichlorophenyl'),
    '*c1cnccn1': ('吡嗪-2-基', 'pyrazin-2-yl'),
    '*c1ccc(C)c(Cl)c1': ('3-氯-4-甲基苯基', '3-chloro-4-methylphenyl'),
    '*c1cccc(C)c1C': ('2,3-二甲基苯基', '2,3-dimethylphenyl'),
    '*c1cc(C)ccc1C': ('2,5-二甲基苯基', '2,5-dimethylphenyl'),
    '*c1cc(Cl)ncn1': ('6-氯嘧啶-4-基', '6-chloropyrimidin-4-yl'),
    '*c1ccc(C)cc1C': ('2,4-二甲基苯基', '2,4-dimethylphenyl'),
    '*c1cc(F)ccc1Br': ('2-溴-5-氟苯基', '2-bromo-5-fluorophenyl'),
    '*c1cc(C)cc(C)c1': ('3,5-二甲基苯基', '3,5-dimethylphenyl'),
    '*c1ccc(C)c(C)c1': ('3,4-二甲基苯基', '3,4-dimethylphenyl'),
    '*c1nc2ccccc2s1': ('1,3-苯并噻唑-2-基', '1,3-benzothiazol-2-yl'),
    '*c1ccc(C(=O)O)cc1': ('4-羧基苯基', '4-carboxyphenyl'),
    '*c1ccc(I)cc1': ('4-碘苯基', '4-iodophenyl'),
    '*c1ccc(C(=O)OC)cc1': ('4-(甲氧羰基)苯基', '4-(methoxycarbonyl)phenyl'),
    '*c1cncc(Cl)n1': ('6-氯吡嗪-2-基', '6-chloropyrazin-2-yl'),
    '*c1ccc([N+](=O)[O-])cn1': ('5-硝基吡啶-2-基', '5-nitropyridin-2-yl'),
    '*c1ccccc1C': ('2-甲基苯基', '2-methylphenyl'),
    '*c1cccc([N+](=O)[O-])c1': ('3-硝基苯基', '3-nitrophenyl'),
    '*c1ccc([N+](=O)[O-])cc1': ('4-硝基苯基', '4-nitrophenyl'),
    '*c1cccc(C)c1': ('3-甲基苯基', '3-methylphenyl'),
    '*c1ccc(C)cc1': ('4-甲基苯基', '4-methylphenyl'),
    '*c1ccc(Cl)cc1F': ('4-氯-2-氟苯基', '4-chloro-2-fluorophenyl'),
    '*c1c(F)c(F)cc(F)c1F': ('2,3,5,6-四氟苯基', '2,3,5,6-tetrafluorophenyl'),
    '*c1ccnc(Cl)c1': ('2-氯吡啶-4-基', '2-chloropyridin-4-yl'),
    '*c1ncccn1': ('嘧啶-2-基', 'pyrimidin-2-yl'),
    '*c1ccc(F)cc1C(F)(F)F': ('2-(三氟甲基)-4-氟苯基', '4-fluoro-2-(trifluoromethyl)phenyl'),
    '*c1ccc(Br)cn1': ('5-溴吡啶-2-基', '5-bromopyridin-2-yl'),
    '*c1ncc(Br)cn1': ('5-溴嘧啶-2-基', '5-bromopyrimidin-2-yl'),
    '*c1c(F)c(F)c(F)c(F)c1F': ('2,3,4,5,6-五氟苯基', '2,3,4,5,6-pentafluorophenyl'),
    '*c1ncccc1F': ('3-氟吡啶-2-基', '3-fluoropyridin-2-yl'),
    '*c1ccc(CS(=O)(=O)NC)cc1': ('4-[(N-甲基甲磺酰氨基)甲基]苯基', '4-[(N-methylmethanesulfonamido)methyl]phenyl'),
    '*c1ncccc1C(F)(F)F': ('3-(三氟甲基)吡啶-2-基', '3-(trifluoromethyl)pyridin-2-yl'),
    '*c1ccccc1[N+](=O)[O-]': ('2-硝基苯基', '2-nitrophenyl'),
    '*c1ncnc2nc[nH]c12': ('7H-嘌呤-6-基', '7H-purin-6-yl'),
}


def wrap(g):
    """取代基前缀按需加括号：含位标/连字符必须包起来，已含括号则换用方括号/花括号。"""
    if not g:
        return g
    if '[' in g:
        return '{' + g + '}'
    if '(' in g or '（' in g:
        return '[' + g + ']'
    if re.search(r'[0-9]', g) or '-' in g:
        return '(' + g + ')'
    return g


def _simple(g):
    return not re.search(r'[0-9()\[\]-]', g)


CN_NUM = {2: '二', 3: '三', 4: '四'}
CN_BIS = {2: '双', 3: '三', 4: '四'}
EN_NUM = {2: 'di', 3: 'tri', 4: 'tetra'}
EN_BIS = {2: 'bis', 3: 'tris', 4: 'tetrakis'}


def merge(locs_names, cn=True):
    """locs_names: [(位次, 基名)] → 合并同名取代基后的前缀列表 [(最小位次, 文本, 基名)]"""
    grp = collections.defaultdict(list)
    for p, nm in locs_names:
        grp[nm].append(p)
    out = []
    for nm, ps in grp.items():
        ps.sort()
        if len(ps) == 1:
            out.append((ps[0], '%d-%s' % (ps[0], wrap(nm)), nm))
            continue
        n = len(ps)
        head = ','.join(str(p) for p in ps) + '-'
        if _simple(nm):
            txt = head + ((CN_NUM if cn else EN_NUM)[n] + nm)
        else:
            k = CN_BIS if cn else EN_BIS
            txt = head + k[n] + wrap(nm)
        out.append((ps[0], txt, nm))
    return out


def frag_of(mol, core_atoms, ring_idx, sub_idx):
    em = Chem.RWMol(mol)
    try:
        Chem.Kekulize(em, clearAromaticFlags=True)
    except Exception:
        pass
    d = em.AddAtom(Chem.Atom(0))
    em.AddBond(d, sub_idx, Chem.BondType.SINGLE)
    em.RemoveBond(ring_idx, sub_idx)
    frag = em.GetMol()
    try:
        Chem.SanitizeMol(frag)
    except Exception:
        return None
    for p in Chem.GetMolFrags(frag, asMols=True, sanitizeFrags=False):
        if any(a.GetAtomicNum() == 0 for a in p.GetAtoms()):
            return Chem.MolToSmiles(p)
    return None


def build(mol):
    """由结构生成 (中文名, 英文名)；无法全覆盖时返回 (None, 失败原因)"""
    mt = mol.GetSubstructMatch(CORE)
    if not mt:
        return None, 'no-core'
    core = set(mt)
    # 1 位 / 2 位取代基
    g1 = g2 = None
    for label, ni in (('1', mt[0]), ('2', mt[1])):
        a = mol.GetAtomWithIdx(ni)
        subs = [n for n in a.GetNeighbors() if n.GetIdx() not in core]
        if not subs:
            continue
        fs = [frag_of(mol, core, ni, s.GetIdx()) for s in subs]
        if len(subs) != 1 or None in fs:
            return None, 'n-sub-%d' % len(subs)
        if label == '1':
            g1 = fs[0]
        else:
            g2 = fs[0]
    if g1 is None and g2 is None:
        return None, 'no-n-sub'
    pos = {k: mt[k] for k in range(4, 8)}
    out_cn, out_en = {}, {}
    for p, idx in pos.items():
        a = mol.GetAtomWithIdx(idx)
        subs = [n for n in a.GetNeighbors() if n.GetIdx() not in core]
        if not subs:
            continue
        if len(subs) > 1:
            return None, 'multi-sub-%d' % p
        f = frag_of(mol, core, idx, subs[0].GetIdx())
        if f is None:
            return None, 'fragfail-%d' % p
        if f not in RING:
            return None, 'ring-unknown:' + f
        out_cn[p], out_en[p] = RING[f]
    gg = g1 if g1 else g2
    if gg not in N1:
        return None, 'n1-unknown:' + str(gg)
    ncn, nen = N1[gg]
    is1 = g1 is not None
    cn_parts = merge([(p, v) for p, v in out_cn.items()], cn=True)
    en_parts = merge([(p, v) for p, v in out_en.items()], cn=False)
    # 中文按位次升序；英文按基名字母序
    cn_parts.sort(key=lambda x: x[0])
    en_parts.sort(key=lambda x: x[2])
    head_cn = '-'.join(t for _, t, _ in cn_parts)
    head_en = '-'.join(t for _, t, _ in en_parts)
    tail_cn = '1-' + wrap(ncn) if is1 else '2-' + wrap(ncn)
    tail_en = '1-' + wrap(nen) if is1 else '2-' + wrap(nen)
    cn = (head_cn + '-' if head_cn else '') + tail_cn + (SUFCN if is1 else SUFCN2)
    en = (head_en + '-' if head_en else '') + tail_en + (SUFEN if is1 else SUFEN2)
    return (cn, en), None


def audit():
    """全量重建并报告；不写盘"""
    import json
    for fn in ('products.107.json', 'products.108.json'):
        rows = json.load(open('search/data/' + fn, encoding='utf-8'))
        stat = collections.Counter()
        samples = []
        new_names = {}
        for r in rows:
            m = Chem.MolFromSmiles(r['s'])
            if m is None:
                stat['bad-mol'] += 1
                continue
            got, err = build(m)
            if got is None:
                stat[err.split(':')[0]] += 1
                if err.startswith(('ring-unknown', 'n1-unknown')) and len(samples) < 8:
                    samples.append((err, r['n']))
                continue
            cn, en = got
            stat['ok'] += 1
            if cn != r['n']:
                stat['cn-changed'] += 1
            if en != r['e']:
                stat['en-changed'] += 1
            new_names[r['s']] = (cn, en)
        print('%s: %s' % (fn, dict(stat)))
        for e, n in samples:
            print('   失败', e, '| 旧名', n)


if __name__ == '__main__':
    audit()
