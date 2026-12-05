# -*- coding: utf-8 -*-
"""全站命名问题总扫描：只读，不写任何分片。
产出 _name_issues_report.json：按问题类型聚合，附样例 code 以便 1:1 定位。
"""
import json, os, re, sys, glob
from collections import defaultdict, Counter

DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'search', 'data')

# ---------- 1. 编者注/内部标记残留 ----------
NOTE_PAT = re.compile(r'(期望排除|排除[，,、]|待核|待确认|存疑|编者注|备注[:：]|TODO|FIXME|'
                      r'\(\s*exclude|excluded\s*\)|not\s+used|placeholder)', re.I)

# ---------- 2. 已知酰肼取代基错名（英文/中文成对） ----------
BAD_SUB = {
    # 错误写法（小写匹配）                    正确 (en, zh)
    'oxamyl':                    ('oxamoyl', '草氨酰'),
    'thenoilyl':                 ('thiophene-2-carbonyl', '2-噻吩甲酰'),
    'thenoil':                   ('thiophene-2-carbonyl', '2-噻吩甲酰'),
    'thenoilhydrazino':          ('thiophene-2-carbonyl', '2-噻吩甲酰'),
    'carboxylyl':                ('carbonyl', '甲酰'),
    'cyclohexanecarboxylyl':     ('cyclohexanecarbonyl', '环己烷甲酰'),
    'acetoyl':                   ('acetyl', '乙酰'),
    'semicarbazide':             ('carbamoyl', '氨基甲酰'),
    'propanehydrazide':          ('propanoyl', '丙酰'),
    'serine hydrazide hydrochloride': ('2-amino-3-hydroxypropanoyl', '2-氨基-3-羟基丙酰'),
    'phenylpropanehydrazide':    ('2-amino-3-phenylpropanoyl', '2-氨基-3-苯基丙酰'),
    'cyclobutanecarboxylic acid, hydrazide': ('cyclobutanecarbonyl', '环丁烷甲酰'),
    'bromophenyl)acetoyl':       ('2-(4-bromophenyl)acetyl', '2-(4-溴苯基)乙酰'),
    'phenylhydrazide':           ('phenylcarbamoyl', '苯基氨基甲酰'),
    'hydrazide hydrochloride':   ('2-amino-3-hydroxypropanoyl', '2-氨基-3-羟基丙酰'),
    'benzenesulfonohydrazide':   ('phenylsulfonyl', '苯磺酰'),
}
BAD_ZH = {
    '草氨酰':   '草氨酰',   # 本身可接受，但需统一为 oxamoyl 对应；先记录
    '噻吩甲酰肼': '2-噻吩甲酰',
    '环己甲酰肼': '环己烷甲酰',
    '氨基脲':   '氨基甲酰',
    '羧酸,酰肼': '甲酰',
    '酰肼盐酸盐': '2-氨基-3-羟基丙酰',
    '苯丙肼':   '2-氨基-3-苯基丙酰',
    '溴苯基)乙酰': '2-(4-溴苯基)乙酰',
    '丙烷酰肼':  '丙酰',
}

# ---------- 3. 中文括号内容白名单（合法的盐/立体化学/编号） ----------
ZH_PAREN_OK = re.compile(r'^(钠盐|钾盐|盐酸盐|氢溴酸盐|硫酸盐|硝酸盐|铵盐|钙盐|镁盐|'
                         r'[A-Za-z]|[0-9]+[A-Za-z]?|[RSENZ]|顺式|反式|[0-9]+[RS]|'
                         r'[0-9]+\s*[:：]\s*[0-9]+|±)$')


def scan_shard(path):
    """返回该分片的问题条目列表"""
    with open(path, encoding='utf-8') as fh:
        rows = json.load(fh)
    out = []
    for r in rows:
        n = r.get('n') or ''
        e = r.get('e') or ''
        a = r.get('a') or ''
        probs = []

        # A. 编者注
        for fld, txt in (('n', n), ('e', e), ('a', a)):
            m = NOTE_PAT.search(txt)
            if m:
                probs.append(('note:%s:%s' % (fld, m.group(1)), txt[:160]))
                break

        # B. 酰肼错名（英文）
        el = e.lower()
        for bad, (good_en, good_zh) in BAD_SUB.items():
            if bad in el:
                probs.append(('badsub_en:%s' % bad, e[:200]))
                break
        # B2. 酰肼错名（中文）
        for bad, good in BAD_ZH.items():
            if bad in n:
                probs.append(('badsub_zh:%s' % bad, n[:200]))
                break

        # C. 中文名括号里出现非白名单内容
        for mm in re.finditer(r'[（(]([^（()）]{1,40})[)）]', n):
            inner = mm.group(1).strip()
            if not ZH_PAREN_OK.match(inner):
                probs.append(('zh_paren:%s' % inner[:30], n[:200]))
                break

        # D. 英文名残留中文
        if re.search(r'[\u4e00-\u9fff]', e):
            probs.append(('en_has_zh', e[:200]))
        # E. 中文名残留英文字母串（>3 连续字母，排除常见缩写）
        if re.search(r'[A-Za-z]{4,}', n):
            probs.append(('zh_has_en', n[:200]))

        if probs:
            out.append({'code': r.get('code'), 'g': r.get('g'), 'i': r.get('i'),
                        'n': n, 'e': e, 'a': a, 'probs': probs})
    return out


def main():
    files = sorted(glob.glob(os.path.join(DATA, 'products.*.json')))
    print('扫描 %d 个分片 ...' % len(files))
    allrows = []
    per_kind = Counter()
    per_shard = {}
    for i, p in enumerate(files):
        sn = os.path.basename(p)
        try:
            got = scan_shard(p)
        except Exception as ex:
            print('  !! %s %s' % (sn, ex)); continue
        if got:
            per_shard[sn] = len(got)
            allrows.extend(got)
            for r in got:
                for k, _ in r['probs']:
                    per_kind[k.split(':')[0]] += 1
        if (i + 1) % 50 == 0:
            print('  %d/%d  累计问题 %d' % (i + 1, len(files), len(allrows)))

    rep = {
        'total_issue_rows': len(allrows),
        'shards_affected': len(per_shard),
        'by_kind': dict(per_kind),
        'per_shard': per_shard,
        'rows': allrows,
    }
    dst = os.path.join(DATA, '_name_issues_report.json')
    with open(dst, 'w', encoding='utf-8') as fh:
        json.dump(rep, fh, ensure_ascii=False, indent=1)
    print('\n问题条目 %d / 涉及分片 %d' % (len(allrows), len(per_shard)))
    print('分类:', json.dumps(dict(per_kind), ensure_ascii=False, indent=1))
    print('报告:', dst)


if __name__ == '__main__':
    main()
