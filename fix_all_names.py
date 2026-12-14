# -*- coding: utf-8 -*-
"""全站命名清理：一次改完所有已确认的命名问题。

四类改动，只动 n / e / a 三个字段，不碰 s / f / m / code / d：
  A. 醛名编者注（10,959 条）
       a 里 '2,4-二醛基苯磺酸（期望排除）' -> '2-甲酰基苯-1,4-二磺酸'
       a 里 '4-乙酰苯甲醛（排除，酮）'       -> '4-乙酰基苯甲醛'
  B. 三嗪酰肼子集（99 条）：酰肼 + 苯偶酰成环时酰基碳丢失，产物是 3-R-三嗪。
       旧名把试剂当取代基写，全部按结构重命名。
  C. 吡唑 N-酰基系列（25 条）：acetoyl/thenoilyl/oxamyl/carboxylyl/
       propanehydrazide/semicarbazide/丝氨酸酰肼盐酸盐/环丁烷羧酸,酰肼 等错名。
  D. 2-取代-异吲哚-1,3-二酮（24 条）：同上，N-(酰肼) 写法改为 N-(酰氨基)。

用法：python fix_all_names.py [--dry]
"""
import json, os, sys, glob, shutil, datetime

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(ROOT, 'search', 'data')
DRY = '--dry' in sys.argv

# ---------------- A. 醛名编者注 ----------------
A_FIX = [
    ('2,4-二醛基苯磺酸（期望排除）', '2-甲酰基苯-1,4-二磺酸'),
    ('4-乙酰苯甲醛（排除，酮）', '4-乙酰基苯甲醛'),
]

# ---------------- B. 三嗪 ----------------
TRI_MAP = json.load(open(os.path.join(ROOT, '_triazine_map.json'), encoding='utf-8'))

# ---------------- C. 吡唑 N-酰基 ----------------
PYR = {
 '1-(2-(1H-吲哚-3-基)乙酰基)-3,5-二苯基-1H-吡唑':
   ('1-[2-(1H-吲哚-3-基)乙酰基]-3,5-二苯基-1H-吡唑',
    '1-[2-(1H-indol-3-yl)acetyl]-3,5-diphenyl-1H-pyrazole'),
 '1-(2-(3-氯苯基)乙酰基)-3,5-二苯基-1H-吡唑':
   ('1-[2-(3-氯苯基)乙酰基]-3,5-二苯基-1H-吡唑',
    '1-[2-(3-chlorophenyl)acetyl]-3,5-diphenyl-1H-pyrazole'),
 '1-(2-(3-甲氧基苯基)乙酰基)-3,5-二苯基-1H-吡唑':
   ('1-[2-(3-甲氧基苯基)乙酰基]-3,5-二苯基-1H-吡唑',
    '1-[2-(3-methoxyphenyl)acetyl]-3,5-diphenyl-1H-pyrazole'),
 '1-(2-(4-氟苯基)乙酰基)-3,5-二苯基-1H-吡唑':
   ('1-[2-(4-氟苯基)乙酰基]-3,5-二苯基-1H-吡唑',
    '1-[2-(4-fluorophenyl)acetyl]-3,5-diphenyl-1H-pyrazole'),
 '1-(2-(萘-1-基)乙酰基)-3,5-二苯基-1H-吡唑':
   ('1-[2-(萘-1-基)乙酰基]-3,5-二苯基-1H-吡唑',
    '1-[2-(naphthalen-1-yl)acetyl]-3,5-diphenyl-1H-pyrazole'),
 '1-(2-噻吩甲酰基)-3,5-二苯基-1H-吡唑':
   ('1-(噻吩-2-甲酰基)-3,5-二苯基-1H-吡唑',
    '1-(thiophene-2-carbonyl)-3,5-diphenyl-1H-pyrazole'),
 '1-(2-噻吩甲酰基)-3-甲基-5-苯基-1H-吡唑':
   ('1-(噻吩-2-甲酰基)-3-甲基-5-苯基-1H-吡唑',
    '1-(thiophene-2-carbonyl)-3-methyl-5-phenyl-1H-pyrazole'),
 '1-(2-氨基-3-苯丙肼)-3,5-二苯基-1H-吡唑':
   ('1-(2-氨基-3-苯基丙酰基)-3,5-二苯基-1H-吡唑',
    '1-(2-amino-3-phenylpropanoyl)-3,5-diphenyl-1H-pyrazole'),
 '1-(N\'-(4-溴苯基)乙酰基)-3,5-二苯基-1H-吡唑':
   ('1-[2-(4-溴苯基)乙酰基]-3,5-二苯基-1H-吡唑',
    '1-[2-(4-bromophenyl)acetyl]-3,5-diphenyl-1H-pyrazole'),
 '1-2-氨基-3-苯丙肼-3-甲基-5-苯基-1H-吡唑':
   ('1-(2-氨基-3-苯基丙酰基)-3-甲基-5-苯基-1H-吡唑',
    '1-(2-amino-3-phenylpropanoyl)-3-methyl-5-phenyl-1H-pyrazole'),
 '1-DL-丝氨酸酰肼盐酸盐-3-甲基-5-苯基-1H-吡唑':
   ('1-(2-氨基-3-羟基丙酰基)-3-甲基-5-苯基-1H-吡唑',
    '1-(2-amino-3-hydroxypropanoyl)-3-methyl-5-phenyl-1H-pyrazole'),
 '1-N\'-(4-溴苯基)乙酰基-3-甲基-5-苯基-1H-吡唑':
   ('1-[2-(4-溴苯基)乙酰基]-3-甲基-5-苯基-1H-吡唑',
    '1-[2-(4-bromophenyl)acetyl]-3-methyl-5-phenyl-1H-pyrazole'),
 '1-[2-(1H-吲哚-3-基)乙酰基]-3-甲基-5-苯基-1H-吡唑':
   ('1-[2-(1H-吲哚-3-基)乙酰基]-3-甲基-5-苯基-1H-吡唑',
    '1-[2-(1H-indol-3-yl)acetyl]-3-methyl-5-phenyl-1H-pyrazole'),
 '1-[2-(3-氯苯基)乙酰基]-3-甲基-5-苯基-1H-吡唑':
   ('1-[2-(3-氯苯基)乙酰基]-3-甲基-5-苯基-1H-吡唑',
    '1-[2-(3-chlorophenyl)acetyl]-3-methyl-5-phenyl-1H-pyrazole'),
 '1-[2-(3-甲氧基苯基)乙酰基]-3-甲基-5-苯基-1H-吡唑':
   ('1-[2-(3-甲氧基苯基)乙酰基]-3-甲基-5-苯基-1H-吡唑',
    '1-[2-(3-methoxyphenyl)acetyl]-3-methyl-5-phenyl-1H-pyrazole'),
 '1-[2-(4-氟苯基)乙酰基]-3-甲基-5-苯基-1H-吡唑':
   ('1-[2-(4-氟苯基)乙酰基]-3-甲基-5-苯基-1H-吡唑',
    '1-[2-(4-fluorophenyl)acetyl]-3-methyl-5-phenyl-1H-pyrazole'),
 '1-[2-(4-氟苯氧基)乙酰基]-3-甲基-5-苯基-1H-吡唑':
   ('1-[2-(4-氟苯氧基)乙酰基]-3-甲基-5-苯基-1H-吡唑',
    '1-[2-(4-fluorophenoxy)acetyl]-3-methyl-5-phenyl-1H-pyrazole'),
 '1-[2-(萘-1-基)乙酰基]-3-甲基-5-苯基-1H-吡唑':
   ('1-[2-(萘-1-基)乙酰基]-3-甲基-5-苯基-1H-吡唑',
    '1-[2-(naphthalen-1-yl)acetyl]-3-methyl-5-phenyl-1H-pyrazole'),
 '1-氨基脲-3-甲基-5-苯基-1H-吡唑':
   ('1-氨基甲酰基-3-甲基-5-苯基-1H-吡唑',
    '1-carbamoyl-3-methyl-5-phenyl-1H-pyrazole'),
 '1-环丁烷羧酸,酰肼-3,5-二苯基-1H-吡唑':
   ('1-环丁烷甲酰基-3,5-二苯基-1H-吡唑',
    '1-(cyclobutanecarbonyl)-3,5-diphenyl-1H-pyrazole'),
 '1-环丁烷羧酸,酰肼-3-甲基-5-苯基-1H-吡唑':
   ('1-环丁烷甲酰基-3-甲基-5-苯基-1H-吡唑',
    '1-(cyclobutanecarbonyl)-3-methyl-5-phenyl-1H-pyrazole'),
 '1-环己甲酰基-3,5-二苯基-1H-吡唑':
   ('1-环己烷甲酰基-3,5-二苯基-1H-吡唑',
    '1-(cyclohexanecarbonyl)-3,5-diphenyl-1H-pyrazole'),
 '1-环己甲酰基-3-甲基-5-苯基-1H-吡唑':
   ('1-环己烷甲酰基-3-甲基-5-苯基-1H-吡唑',
    '1-(cyclohexanecarbonyl)-3-methyl-5-phenyl-1H-pyrazole'),
 '1-草氨酰基-3,5-二苯基-1H-吡唑':
   ('1-草氨酰基-3,5-二苯基-1H-吡唑',
    '1-oxamoyl-3,5-diphenyl-1H-pyrazole'),
 '1-草氨酰基-3-甲基-5-苯基-1H-吡唑':
   ('1-草氨酰基-3-甲基-5-苯基-1H-吡唑',
    '1-oxamoyl-3-methyl-5-phenyl-1H-pyrazole'),
}

# ---------------- D. 异吲哚二酮 ----------------
SCAF = [
    ('1H-吡咯并[3,4-b]吡啶-5,7(6H)-二酮', '1H-pyrrolo[3,4-b]pyridine-5,7(6H)-dione'),
    ('1H-吡咯并[3,4-b]吡嗪-5,7(6H)-二酮', '1H-pyrrolo[3,4-b]pyrazine-5,7(6H)-dione'),
    ('1H-吡咯并[3,4-c]吡啶-5,7(6H)-二酮', '1H-pyrrolo[3,4-c]pyridine-5,7(6H)-dione'),
    ('1H-异吲哚-1,3(2H)-二酮',            '1H-isoindole-1,3(2H)-dione'),
]
# (旧取代基 zh, 旧 en, 新 zh, 新 en, 是否盐酸盐)
ISO_SUB = [
    ('2-噻吩甲酰基酰肼', '2-thenoilhydrazide',
     '噻吩-2-甲酰氨基', 'thiophene-2-carbonylamino', False),
    ('3-苯丙肼-2-基', '3-phenylpropanehydrazide-2-yl',
     '2-氨基-3-苯基丙酰氨基', '2-amino-3-phenylpropanoylamino', False),
    ('DL-丝氨酸酰肼盐酸盐', 'dl-serine hydrazide hydrochloride',
     '2-氨基-3-羟基丙酰氨基', '2-amino-3-hydroxypropanoylamino', True),
    ("N'-(4-溴苯基)乙酰基酰肼", "n'-(4-bromophenyl)acetohydrazide",
     '2-(4-溴苯基)乙酰氨基', '2-(4-bromophenyl)acetylamino', False),
    ('氨基脲', 'semicarbazide',
     '氨基甲酰氨基', 'carbamoylamino', False),
    ('环丁烷羧酸,酰肼', 'Cyclobutanecarboxylic acid, hydrazide',
     '环丁烷甲酰氨基', 'cyclobutanecarbonylamino', False),
]
ISO = {}
for sz, se in SCAF:
    for oz, oe, nz, ne, salt in ISO_SUB:
        o = 'N-(%s)-%s' % (oz, sz)
        n = 'N-(%s)-%s' % (nz, sz) + (' 盐酸盐' if salt else '')
        oe_ = 'N-(%s)-%s' % (oe, se)
        ne_ = 'N-(%s)-%s' % (ne, se) + (' hydrochloride' if salt else '')
        ISO[o] = (n, ne_)

NAME_MAP = {}
NAME_MAP.update(TRI_MAP)
NAME_MAP.update(PYR)
NAME_MAP.update(ISO)


def main():
    files = sorted(glob.glob(os.path.join(DATA, 'products.[0-9]*.json')))
    print('分片 %d  改名表 %d 条（三嗪 %d / 吡唑 %d / 异吲哚 %d）'
          % (len(files), len(NAME_MAP), len(TRI_MAP), len(PYR), len(ISO)))
    if not DRY:
        bak = os.path.join(DATA, '_backup_namefix_all_%s'
                           % datetime.datetime.now().strftime('%Y%m%d_%H%M%S'))
        os.makedirs(bak, exist_ok=True)
        print('备份目录:', bak)

    st = {'A_rows': 0, 'A_shards': 0, 'B_rows': 0, 'B_shards': 0,
          'shards_written': 0, 'unmatched': set()}
    hit_names = set()
    for i, p in enumerate(files):
        sn = os.path.basename(p)
        rows = json.load(open(p, encoding='utf-8'))
        chg_a = chg_b = 0
        for r in rows:
            a = r.get('a') or ''
            if a:
                na = a
                for o, n in A_FIX:
                    if o in na:
                        na = na.replace(o, n)
                if na != a:
                    r['a'] = na
                    chg_a += 1
            n0 = r.get('n') or ''
            if n0 in NAME_MAP:
                nn, ne = NAME_MAP[n0]
                r['n'] = nn
                r['e'] = ne
                chg_b += 1
                hit_names.add(n0)
        if chg_a or chg_b:
            st['A_rows'] += chg_a
            st['B_rows'] += chg_b
            if chg_a: st['A_shards'] += 1
            if chg_b: st['B_shards'] += 1
            st['shards_written'] += 1
            if not DRY:
                if chg_a:
                    shutil.copy2(p, os.path.join(bak, sn))
                with open(p, 'w', encoding='utf-8', newline='') as fh:
                    fh.write(json.dumps(rows, ensure_ascii=False, separators=(',', ':')))
        if (i + 1) % 50 == 0:
            print('  %d/%d  已改分片 %d' % (i + 1, len(files), st['shards_written']), flush=True)

    st['unmatched'] = sorted(set(NAME_MAP) - hit_names)
    print('\nA 醛名编者注 : %d 条 / %d 分片' % (st['A_rows'], st['A_shards']))
    print('B 结构错名   : %d 条 / %d 分片' % (st['B_rows'], st['B_shards']))
    print('写盘分片     : %d' % st['shards_written'])
    if st['unmatched']:
        print('!! 未命中 %d 条:' % len(st['unmatched']))
        for x in st['unmatched'][:20]:
            print('   ', x)
    else:
        print('改名表全部命中。')
    if DRY:
        print('（dry-run，未写盘）')


if __name__ == '__main__':
    main()
