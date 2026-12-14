#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""全库命名规范审计（2026-12-03）。

规则来自用户既定口径：
  · 产物名必须是结构本身的名字，不许夹带原料/CAS/编号/注释尾巴
  · 带 "-" / "(" 的取代前缀必须加括号；简单基团裸写
  · 环位标大写（1H/2H/4H）；英文取代基字母序、中文位次升序
  · 一个结构一个名：同名不同结构、同结构不同名都算错

用法: python name_audit.py [--json out.json]
"""
import argparse, glob, json, os, re, sys, collections

DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'search', 'data')
SHARD_RE = re.compile(r'products\.(\d+)\.json$')
CJK = r'\u4e00-\u9fff'

ELEM = {'H', 'N', 'O', 'S', 'P', 'F', 'Cl', 'Br', 'I', 'B', 'C', 'Si', 'Se'}
# 中文名里合法出现的拉丁片段：环位标后缀(a~f)、立体/构型符、缩写
WHITE = ELEM | set('abcdefghijklmnopqrstuvwxyz') | {
    'tert', 'sec', 'iso', 'cis', 'trans', 'DL', 'D', 'L', 'rac', 'n', 'o', 'p', 'm',
    'H-Phe-NHNH2', 'CAS', 'NMR', 'IR',
}

PAREN_PAIRS = {'(': ')', '（': '）', '[': ']', '［': '］', '【': '】'}

RULES = [
    ('TAG', '残留原料标签（醛：/酸酐：/aldehyde:）', 'ne',
     r'[［【\[]\s*(?:醛|酸酐|二酮)\s*[：:]|\[(?:aldehyde|anhydride|diketone)\s*:', 0),
    ('CAS', '名称夹带 CAS 号', 'ne', r'CAS\s*[：:]?\s*\d{2,7}-\d{2}-\d', 0),
    ('NOTE', '名称残留中文注释（排除/待定/备注）', 'ne',
     r'[（(][^）)]*(?:排除|待定|备注|存疑|未知|不反应|无产物)[^）)]*[）)]', 0),
    ('COND', '「A缩B」拼接式命名（非系统命名）', 'n', r'[\u4e00-\u9fff]缩[\u4e00-\u9fff0-9]', 0),
    ('FULLW', '全角字母/数字', 'ne', r'[０-９Ａ-Ｚａ-ｚ]', 0),
    ('FWCOM', '中文名用全角逗号/分号', 'n', r'[，；]', 0),
    ('TRAILSP', '名称首尾有空白', 'ne', r'^\s|\s$', 0),
    ('SPACE2', '名称含连续空格', 'ne', r'\s{2,}', 0),
    ('DASH2', '连字符重复（--）', 'ne', r'--', 0),
    ('CNSP', '中文名含半角空格', 'n', r' ', 0),
    ('EN_CN', '英文名夹中文字符', 'e', r'[' + CJK + r']', 0),
    ('LOCASE', '环位标小写（1h-/2h-/4h-）', 'e', r'(?<![A-Za-z])[0-9][hnos](?=[-[])', 0),
    ('ENDDOT', '名称以标点结尾', 'ne', r'[。，、,.;；:：]$', 0),
    ('CASNAME', '英文名为 CAS 倒置名（Benzenamine, …）', 'e', r'^[A-Z][a-z]+(?:e|ne|ol|acid),\s', 0),
    ('ELSEMI', '名称含分号（疑多组分/残留）', 'ne', r';', 0),
    ('NEST', '嵌套取代基未加括号（1-4-氯苯基 式）', 'n',
     r'[0-9]-[0-9]+-(?:氯|溴|氟|碘|甲基|甲氧基|乙氧基|硝基|羟基|氨基|氰基|三氟甲基)'
     r'[^-（）()]*?(?:苯基|吡啶基|萘基|呋喃基|噻吩基|吲哚基|苯胺基)', 0),
]


def paren_ok(s):
    st = []
    for ch in s:
        if ch in PAREN_PAIRS:
            st.append(PAREN_PAIRS[ch])
        elif ch in ')]）］】':
            if not st or st.pop() != ch:
                return False
    return not st


def cn_en_words(s):
    out = []
    for m in re.finditer(r'[A-Za-z]{2,}', s):
        w = m.group(0)
        if w in WHITE:
            continue
        out.append(w)
    return out


def en_upper_word(s):
    """词中出现异常大写的片段（Dichlorophenyl / 全大写词）。"""
    out = []
    for m in re.finditer(r'[A-Za-z]+', s):
        w = m.group(0)
        if w in ELEM or w.isupper() and len(w) <= 5 and w in ('DL', 'DSC', 'TGA'):
            continue
        if w[1:] and any(c.isupper() for c in w[1:]):
            out.append(w)
    return out


def locants_desc(s):
    for m in re.finditer(r'([0-9]+(?:,[0-9]+)*)-[^0-9\-（）()]{1,12}?-([0-9]+(?:,[0-9]+)*)-', s):
        a = [int(x) for x in m.group(1).split(',')]
        b = [int(x) for x in m.group(2).split(',')]
        if max(a) > min(b):
            return m.group(0)
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--json', default='name_audit.json')
    ap.add_argument('--maxsamples', type=int, default=8)
    a = ap.parse_args()

    # 只审清单内的分片（部署口径）；磁盘上残留的孤儿分片不算
    man = json.load(open(os.path.join(DATA, 'products.manifest.json'), encoding='utf-8'))
    shards = sorted((int(m.group(1)), os.path.join(DATA, s))
                    for s in man['shards'] if (m := SHARD_RE.search(s)))
    cnt = collections.Counter()
    per = collections.defaultdict(collections.Counter)
    samples = collections.defaultdict(list)
    name2smi, smi2name = collections.defaultdict(set), collections.defaultdict(set)
    name_shard = {}
    total = 0

    def hit(code, i, n, e, tag=None):
        cnt[code] += 1
        per[i][code] += 1
        s = samples[code]
        if len(s) < a.maxsamples:
            s.append({'shard': i, 'n': n[:120], 'e': e[:120], 'x': tag or ''})

    for i, p in shards:
        rs = json.load(open(p, encoding='utf-8'))
        total += len(rs)
        for r in rs:
            n, e = r.get('n', '') or '', r.get('e', '') or ''
            name2smi[n].add(r.get('s', ''))
            smi2name[r.get('s', '')].add(n)
            name_shard.setdefault(n, i)
            if not n or not e:
                hit('EMPTY', i, n, e)
                continue
            for code, desc, fields, rx, _ in RULES:
                for f in fields:
                    v = n if f == 'n' else e
                    m = re.search(rx, v)
                    if m:
                        hit(code + '.' + f, i, n, e, m.group(0))
            if not paren_ok(n):
                hit('PAREN.n', i, n, e)
            if not paren_ok(e):
                hit('PAREN.e', i, n, e)
            w = cn_en_words(n)
            if w:
                hit('CN_EN.n', i, n, e, ','.join(w[:3]))
            uw = en_upper_word(e)
            if uw:
                hit('ENUPCASE.e', i, n, e, ','.join(uw[:3]))

    dupn = {k: v for k, v in name2smi.items() if len(v) > 1}
    dups = {k: v for k, v in smi2name.items() if len(v) > 1}
    print('全库记录 %d ｜ 分片 %d' % (total, len(shards)))
    print('\n=== 逐规则命中 ===')
    desc = {c: d for c, d, _, _, _ in RULES}
    desc.update({'PAREN': '括号不配对', 'CN_EN': '中文名夹英文单词', 'ENUPCASE': '英文词中异常大写',
                 'LOCDESC': '中文位次降序（应升序）', 'EMPTY': '中/英文名为空'})
    for k, v in cnt.most_common():
        print('%-12s %10d   %s' % (k, v, desc.get(k.split('.')[0], '')))
    print('\n同名不同结构: %d 名 / %d 条' % (len(dupn), sum(len(v) for v in dupn.values())))
    print('同结构不同名: %d 结构 / %d 条' % (len(dups), sum(len(v) for v in dups.values())))

    dup_shard = collections.Counter()
    for k, v in dupn.items():
        dup_shard[name_shard.get(k, -1)] += len(v)
    print('同名不同结构 分片分布 top10:', dup_shard.most_common(10))

    out = {'total': total, 'shards': len(shards),
           'rules': dict(cnt), 'per_shard': {str(k): dict(v) for k, v in per.items()},
           'dup_name': {'names': len(dupn), 'records': sum(len(v) for v in dupn.values()),
                        'by_shard': dict(dup_shard),
                        'top': [{'name': k, 'n': len(v), 'smiles': list(v)[:5], 'shard': name_shard.get(k)}
                                for k, v in sorted(dupn.items(), key=lambda kv: -len(kv[1]))[:60]]},
           'dup_struct': {'structs': len(dups), 'records': sum(len(v) for v in dups.values()),
                          'top': [{'smiles': k, 'n': len(v), 'names': list(v)[:5]}
                                  for k, v in sorted(dups.items(), key=lambda kv: -len(kv[1]))[:40]]},
           'samples': dict(samples)}
    json.dump(out, open(a.json, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    print('\nJSON -> %s' % a.json)


if __name__ == '__main__':
    sys.exit(main())
