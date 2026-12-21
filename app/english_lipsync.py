"""英語歌詞 → 音節ごとの口形 (歌唱判定 MIDI の英語トラック用)。

英単語はつづりの母音字を見ても口形が決まらない (``Claus`` は「お」、``comin'`` は
「あ・い」) ので、発音辞書 (CMUdict、``app/lexicon/``) で音素に直し、音節に分けて
「主母音 → わたり (二重母音)」「唇を閉じるか」だけを取り出す。

歌詞の書式は Synthesizer V の書き出しに合わせる:

- ``Santa`` ``+``  : ``+`` は直前の単語の **次の音節**
- ``town`` ``-``   : ``-`` は今の音節を **伸ばす**
- ``hap-`` ``py``  : 末尾ハイフンで分けた書き方 (歌詞カード・楽譜ソフト) も 1 単語に戻す
- ``.t ah m`` / ``[t ah m]`` : 音素の直接指定 (ARPAbet)。辞書に無い語・読みを変えたい語用

英語の母音は あいうえお の 5 形に寄せた近似 (``PHONE_VOWELS``)。
"""

from __future__ import annotations

import gzip
import re
import threading
import unicodedata
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

_LEXICON_PATH = Path(__file__).resolve().parent / "lexicon" / "cmudict_en.txt.gz"

# ARPAbet の母音 → 口形。2 文字はわたり (終わりだけ 2 文字目の口)。
PHONE_VOWELS = {
    "AA": "a", "AE": "a", "AH": "a", "AX": "a", "ER": "a", "AO": "o",
    "AW": "au", "AY": "ai", "EH": "e", "EY": "ei", "IH": "i", "IY": "i",
    "OW": "ou", "OY": "oi", "UH": "u", "UW": "u",
}
_CONSONANTS = set("B CH D DH DX F G HH JH K L M N NG P R S SH T TH V W Y Z ZH".split())
_LIPS = {"M", "B", "P"}
# 母音間の子音のうち、次の音節の頭に付けられる並び (1 子音は NG 以外すべて可)。
_ONSETS = {
    tuple(s.split()) for s in (
        "P L|P R|P Y|B L|B R|B Y|T R|T W|D R|D W|K L|K R|K W|K Y|G L|G R|G W|F L|F R|F Y|V Y|"
        "TH R|TH W|SH R|HH Y|HH W|M Y|S P|S T|S K|S M|S N|S F|S W|S L|"
        "S P L|S P R|S P Y|S T R|S K R|S K W|S K Y"
    ).split("|")
}

# 辞書に無い / 辞書の読みが歌詞と合わない語 (n は文字名の「エン」で載っている)。
_OVERRIDES = {
    "n": "AH N", "'n": "AH N", "'n'": "AH N", "n'": "AH N",
    "whoah": "W OW", "woah": "W OW", "whoa": "W OW", "wo": "W OW", "woo": "W UW",
    "ooh": "UW", "oo": "UW", "ohh": "OW", "ah": "AA", "aah": "AA", "la": "L AA",
    "na": "N AA", "da": "D AA", "ba": "B AA", "doo": "D UW", "soo": "S OW", "yeah": "Y AE", "hey": "HH EY",
    "m": "M", "mm": "M", "mmm": "M", "hm": "M", "hmm": "M",
    "'cause": "K AH Z", "cuz": "K AH Z", "'em": "AH M", "'til": "T IH L",
    "tum": "T AH M", "rooty": "R UW T IY",
}


@dataclass(frozen=True)
class Syllable:
    vowels: str  # "a" / "au" (わたり) / "n" (母音なし = 閉じたまま。ハミング)
    close_head: bool = False  # 音節の頭に m / b / p
    close_tail: bool = False  # 音節の終わりに m / b / p
    kana_n: bool = False  # 英語曲の中のかなで、末尾が「ん」(「かん」)。長めに閉じる


_LEXICON: dict[str, str] | None = None
_LEXICON_LOCK = threading.Lock()


def _lexicon() -> dict[str, str]:
    """初めて英語歌詞を見たときだけ読む (約 12 万語)。"""
    global _LEXICON
    with _LEXICON_LOCK:
        if _LEXICON is None:
            table: dict[str, str] = {}
            with gzip.open(_LEXICON_PATH, "rt", encoding="utf-8") as fh:
                for line in fh:
                    if not line.startswith(";;;"):
                        word, _, phones = line.rstrip("\n").partition(" ")
                        table[word] = phones
            _LEXICON = table
        return _LEXICON


def normalize_word(text: str) -> str:
    """小文字化・引用符の統一・句読点除去。アポストロフィは読みに効くので残す。"""
    s = unicodedata.normalize("NFKC", text).lower()
    s = s.replace("\u2019", "'").replace("\u2018", "'").replace("`", "'")
    s = "".join(c for c in unicodedata.normalize("NFD", s) if not unicodedata.combining(c))
    return re.sub(r"[^a-z']", "", s)


def lookup(word: str) -> list[str] | None:
    """辞書の音素列。's / in' / のばし表記 (``sooo``) は元の語に戻して引く。"""
    lex = _lexicon()
    bare = word.strip("'")
    if not bare:
        return None
    candidates = [word, bare]
    if bare.endswith("in") and word.endswith("'"):
        candidates.append(bare + "g")
    if bare.endswith("'s"):
        candidates.append(bare[:-2])
    for width in (2, 1):
        candidates.append(re.sub(r"(.)\1{2,}", lambda m, w=width: m.group(1) * w, bare))
    for cand in candidates:
        phones = _OVERRIDES.get(cand) or lex.get(cand)
        if phones:
            return phones.split()
    return None


# つづりからの推定。上から順に、先に合ったものを採る。口形に効くものだけ。
_SPELLING: list[tuple[str, str]] = [
    (r"eigh", "EY"), (r"igh", "AY"), (r"ough", "AO"), (r"augh", "AO"),
    (r"tion|sion", "SH AH N"), (r"le$", "AH L"),
    (r"a(?=[^aeiouywxr'](?:e$|es$|ed$))", "EY"), (r"i(?=[^aeiouywxr'](?:e$|es$|ed$))", "AY"),
    (r"o(?=[^aeiouywxr'](?:e$|es$|ed$))", "OW"), (r"u(?=[^aeiouywxr'](?:e$|es$|ed$))", "UW"),
    (r"ee|ea|ie(?!$)", "IY"), (r"ie$", "IY"), (r"oo|ew|ue", "UW"), (r"ou", "AW"),
    (r"ow$", "OW"), (r"ow", "AW"), (r"oa", "OW"), (r"oi|oy", "OY"), (r"ai|ay|ei|ey", "EY"),
    (r"au|aw", "AO"), (r"er|ir|ur", "ER"), (r"ar", "AA R"), (r"or", "AO R"),
    (r"ah", "AA"), (r"oh", "OW"), (r"uh", "AH"), (r"eh", "EH"),
    (r"(?<=[^aeiouy'])e(?=s?$)", ""), (r"y(?=[aeiou])", "Y"),
    (r"a", "AE"), (r"e", "EH"), (r"i", "IH"), (r"o$", "OW"), (r"o", "AA"), (r"u", "AH"), (r"y", "IY"),
    (r"ch", "CH"), (r"sh", "SH"), (r"th", "TH"), (r"ph", "F"), (r"ng", "NG"), (r"ck", "K"), (r"qu", "K W"),
    (r"mb$", "M"), (r"wh", "W"), (r"b+", "B"), (r"c+|k+|q", "K"), (r"d+", "D"), (r"f+", "F"), (r"g+", "G"),
    (r"h", "HH"), (r"j", "JH"), (r"l+", "L"), (r"m+", "M"), (r"n+", "N"), (r"p+", "P"), (r"r+", "R"),
    (r"s+", "S"), (r"t+", "T"), (r"v+", "V"), (r"w", "W"), (r"x", "K S"), (r"z+", "Z"), (r"'", ""),
]
_SPELLING_RE = [(re.compile(pat), phones) for pat, phones in _SPELLING]


def guess_phones(word: str) -> list[str]:
    """辞書に無い語の音素を、つづりの規則で推定する。"""
    word = re.sub(r"(.)\1{2,}", r"\1\1", word)
    out: list[str] = []
    pos = 0
    while pos < len(word):
        for pattern, phones in _SPELLING_RE:
            m = pattern.match(word, pos)
            if m:
                out.extend(phones.split())
                pos = m.end()
                break
        else:
            pos += 1
    vowels = [p for p in out if p in PHONE_VOWELS]
    if not vowels and "e" in word:  # be / the 型: 唯一の母音が語末の e
        out.append("IY")
    elif vowels == ["IY"] and word.endswith("y") and not word.endswith(("ey", "ay", "oy")):
        out[out.index("IY")] = "AY"  # cry / sky 型
    return out


def explicit_phones(text: str) -> list[str] | None:
    """``.t ah m`` / ``[t ah m]`` の直接指定。1 つでも音素でなければ None。"""
    s = text.strip()
    if s.startswith("[") and s.endswith("]"):
        s = s[1:-1]
    elif s.startswith("."):
        s = s[1:]
    else:
        return None
    phones = [re.sub(r"\d", "", p).upper() for p in s.split()]
    if phones and all(p in PHONE_VOWELS or p in _CONSONANTS for p in phones):
        return phones
    return None


def syllabify(phones: list[str]) -> list[Syllable]:
    nuclei = [i for i, p in enumerate(phones) if p in PHONE_VOWELS]
    if not nuclei:
        # ハミング (m) は閉じたまま。子音だけの語は口形を決められない。
        return [Syllable("n")] if any(p in _LIPS for p in phones) else []
    starts = [0]
    for prev, cur in zip(nuclei, nuclei[1:]):
        split = cur
        for k in range(prev + 1, cur):
            cluster = tuple(phones[k:cur])
            if cluster in _ONSETS or (len(cluster) == 1 and cluster[0] != "NG"):
                split = k
                break
        starts.append(split)
    ends = starts[1:] + [len(phones)]
    return [
        Syllable(
            vowels=PHONE_VOWELS[phones[n]],
            close_head=any(p in _LIPS for p in phones[s:n]),
            close_tail=any(p in _LIPS for p in phones[n + 1:e]),
        )
        for s, n, e in zip(starts, nuclei, ends)
    ]


@lru_cache(maxsize=4096)
def word_syllables(text: str) -> tuple[Syllable, ...]:
    """歌詞 1 つ (通常は 1 単語。空白・ハイフン区切りの複数語も可) → 音節列。"""
    direct = explicit_phones(text)
    if direct is not None:
        return tuple(syllabify(direct))
    out: list[Syllable] = []
    for part in re.split(r"[\s\-\u2010-\u2015_/\\]+", text):
        word = normalize_word(part)
        if word.strip("'"):
            out.extend(syllabify(lookup(word) or guess_phones(word)))
    return tuple(out)


def is_known_word(text: str) -> bool:
    return explicit_phones(text) is not None or lookup(normalize_word(text)) is not None
