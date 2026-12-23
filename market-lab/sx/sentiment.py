"""Headline and announcement sentiment, from a hand-written finance word list (no AI service, no key).

A score runs from -1 (clearly bad for the stock) to +1 (clearly good). It is a rough reading of the words:
it cannot tell a result that beat a high hope from one that missed it, and it does not know how big the
news is for this company. Routine filings (meeting dates, trading-window notices, newspaper copies) score 0
and are left out of every average. Use it to see where the news is, then read the headline.
"""
import math
import re

# (pattern, weight). The first matching words add up; the total is squeezed into -1..+1.
POS = [
    (r"\b(bag(?:s|ged|ging)?|win(?:s|ning)?|won|secur(?:es|ed|ing)|receiv(?:es|ed|ing)|awarded|emerg(?:es|ed) (?:as )?(?:the )?l1|lowest bidder)\b.{0,60}\b(orders?|work orders?|contracts?|projects?|tenders?|loa|loi)\b", 1.6),
    (r"\bletters? of (?:award|intent|acceptance)\b", 1.3),
    (r"\b(order (?:book|inflow|win)s?|new orders?|repeat orders?)\b", 1.2),
    (r"\b(record|highest[- ]ever|all[- ]time high)\b.{0,25}\b(profit|revenue|sales|earnings|order|production|volumes?)\b", 1.6),
    (r"\b(profit|net profit|pat|ebitda|revenue|sales|earnings|income)\b.{0,25}\b(rises?|rose|jump(?:s|ed)|surg(?:es|ed)|soar(?:s|ed)|grow(?:s|n)?|grew|up|climb(?:s|ed)|doubl(?:es|ed)|improv(?:es|ed))\b", 1.3),
    (r"\b(beats?|tops?|exceeds?)\b.{0,20}\b(estimates?|expectations?|street)\b", 1.5),
    (r"\b(turns? profitable|return to profit|swings? to (?:a )?profit)\b", 1.6),
    (r"\b(buy back|buyback)\b", 1.4), (r"\b(special |interim |final )?dividend\b", 0.9), (r"\b(bonus (?:issue|shares?)|stock split|sub-?division)\b", 0.8),
    (r"\b(upgrade[sd]?|initiates? .{0,10}buy|outperform|overweight|target (?:price )?(?:raised|hiked|increased))\b", 1.3),
    (r"\b(acqui(?:res?|red|ring|sition)|takes? over|took over|stake (?:buy|purchase|increase)|invest(?:s|ed|ing)|investment of)\b", 0.8),
    (r"\b(expansion|capacity (?:addition|expansion)|commission(?:s|ed|ing)|new plant|capex)\b", 0.7),
    (r"\b(approval|approved by|usfda (?:nod|approval)|clearance|licen[cs]e granted)\b", 0.9),
    (r"\b(partnership|tie-?up|collaborat\w+|mou|joint venture)\b", 0.5),
    (r"\b(rall(?:y|ies|ied)|surg(?:es|ed|ing)|soar(?:s|ed|ing)|jump(?:s|ed|ing)|zoom(?:s|ed)|spik(?:es|ed)|hits? (?:a )?(?:record|52[- ]week high|new high)|upper circuit)\b", 1.0),
    (r"\b(strong|robust|healthy|stellar|bumper) (?:q[1-4]|results?|earnings|growth|demand|numbers?)\b", 1.2),
    (r"\b(debt[- ]free|repay(?:s|ment)? (?:of )?debt|reduces? debt|rating (?:upgrade|upgraded))\b", 1.1),
    (r"\b(promoter(?:s)? (?:buy|buys|increase|raises?) )", 1.0),
    (r"\b(reinstat\w+|reviv(?:es|ed|ing|al)\b.{0,30}\b(?:contract|order|licen[cs]e)|(?:contract|order) (?:is |was )?reviv\w+)", 1.3),
    (r"\b(leadership|management|succession) (?:transition|plan)|transition (?:is |was )?(?:nearly |almost )?complete|completion of (?:the |its )?(?:leadership )?transition|new (?:ceo|chief executive)|appoints? .{0,40}\b(ceo|chief executive)\b", 0.7),
]
NEG = [
    (r"\b(net )?loss(?:es)?\b|\bposts? (?:a )?loss|\bwidens? loss", -1.4),
    (r"\b(profit|net profit|pat|ebitda|revenue|sales|earnings|income)\b.{0,25}\b(falls?|fell|drop(?:s|ped)?|declin(?:es|ed)|slump(?:s|ed)?|plung(?:es|ed)|dip(?:s|ped)?|tumbl(?:es|ed)|down|shrinks?|shrank|slides?|slid|halv(?:es|ed))\b", -1.3),
    (r"\b(misses?|falls? short of|below)\b.{0,20}\b(estimates?|expectations?|street)\b", -1.5),
    (r"\b(fraud|scam|forgery|embezzle\w*|money laundering|siphon\w*|irregularit\w+)\b", -2.2),
    (r"\b(raid[sd]?|searches?|probe|investigation|enforcement directorate|\bed\b|cbi|sfio|show[- ]cause)\b", -1.5),
    (r"\b(sebi (?:order|penalty|bars?|bans?)|penalty|fine[sd]?|barred|debarred|suspended)\b", -1.4),
    (r"\b(default(?:s|ed)?|insolven\w+|nclt|bankrupt\w*|winding up|resolution process|cirp)\b", -2.0),
    (r"\b(downgrade[sd]?|sell rating|underperform|underweight|target (?:price )?(?:cut|lowered|slashed|reduced))\b", -1.3),
    # who leaves matters: a CEO, CFO or auditor going is a worry; a non-executive or family director leaving a board is routine
    (r"\b(ceo|cfo|chief (?:executive|financial|operating) officer|managing director|auditor|company secretary|key managerial)\b.{0,40}\b(resign\w*|steps? down|quits?|cessation)\b", -1.2),
    (r"\b(resign\w*|steps? down|quits?)\b.{0,60}\b(ceo|cfo|chief (?:executive|financial|operating) officer|managing director|auditor|company secretary|key managerial)\b", -1.2),
    (r"\b(resign\w*|steps? down|quits?)\b.{0,50}\bchairman\b", -0.4),
    (r"\b(resign\w*|steps? down|quits?)\b.{0,60}\b(non[- ]executive|independent|nominee|additional) director\b", -0.2),
    (r"\bresign\w*\b.{0,80}\b(personal reasons|other commitments|pre-?occupation)\b", -0.5),
    (r"\b(recall|warning letter|form 483|usfda (?:observations?|import alert|ban)|import alert|plant shut\w*)\b", -1.6),
    (r"\b(fire|explosion|accident|strike|lockout|shutdown|shut down|outage|halts? (?:production|operations))\b", -1.2),
    (r"\b(cyber(?:-| )?(?:security )?(?:incident|attack)|data breach|ransomware)\b", -1.2),
    (r"\b(pledge[sd]?|invocation of pledge)\b", -0.9),
    (r"\b(promoter(?:s)? (?:sell|sells|sold|reduces?|offload\w*)|stake sale|block deal.{0,15}sell|offer for sale)\b", -0.9),
    (r"\b(fall(?:s|en)?|fell|drop(?:s|ped)?|tumbl(?:es|ed)|crash(?:es|ed)?|plung(?:es|ed)|slump(?:s|ed)?|sink(?:s)?|sank|slid(?:es|e)?|hits? (?:a )?(?:52[- ]week low|new low|lower circuit)|lower circuit)\b", -1.0),
    (r"\b(weak|poor|disappointing|dismal|soft) (?:q[1-4]|results?|earnings|growth|demand|numbers?|show)\b", -1.2),
    (r"\b(tariff|ban(?:s|ned)?|curbs?|crackdown|cancel(?:s|led)?|terminat\w+) ", -0.8),
    (r"\b(delay(?:s|ed)?|postpone[sd]?|withdraws?|withdrawn|scrap(?:s|ped))\b", -0.6),
    (r"\b(raises? alarm|concern|worry|worries|risk of|pressure on)\b", -0.5),
]
# filings that carry no view: a date, a notice or a copy of what was already published
ROUTINE = re.compile(
    r"(trading window|intimation of (?:board )?meeting|schedule of (?:analyst|investor)|analyst(?:s)?/? ?institutional|investor (?:meet|call|presentation)|"
    r"earnings call|newspaper (?:publication|advertisement)|loss of share certificate|duplicate share|"
    r"compliance certificate|certificate under regulation|reconciliation of share capital|record date|book closure|"
    r"general meeting|agm|postal ballot|e-voting|change in (?:address|registrar)|copy of (?:the )?newspaper|"
    r"submission of|closure of trading|disclosure under regulation 74|regulation 40)", re.I)

_POS = [(re.compile(p, re.I), w) for p, w in POS]
_NEG = [(re.compile(p, re.I), w) for p, w in NEG]


_REVERSED = re.compile(r"\b(?:revok\w*|rescind\w*|withdr[ae]w\w*|revers\w*|annul\w*|set aside|cancel\w*)\s+(?:the |its |their |a )?(?:notice of )?(?:terminat\w+|ban\b|penalt\w+|suspension)", re.I)


def score(text):
    """-> (score -1..1, [the words that decided it]). A routine filing gives (0.0, [])."""
    t = (text or "").strip()
    t = _REVERSED.sub("reinstated", t)           # "revoking the termination" is the opposite of a termination
    if not t:
        return 0.0, []
    total, why = 0.0, []
    for rx, w in _POS + _NEG:
        m = rx.search(t)
        if m:
            total += w
            why.append(m.group(0).strip()[:60])
    if not why and ROUTINE.search(t):
        return 0.0, []
    return round(math.tanh(total / 2.2), 2), why[:4]


def label(s):
    return "positive" if s >= 0.25 else "negative" if s <= -0.25 else "neutral"


def is_routine(text):
    return bool(ROUTINE.search(text or "")) and score(text)[0] == 0.0
