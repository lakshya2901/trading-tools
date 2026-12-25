"""Sahi's live feed and Angel One page names. Run: .venv/bin/python -m unittest discover -s tests -v   (from the market-lab folder)"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lab import brokers as B          # noqa: E402
from sx import angelpage as AP        # noqa: E402
from sx import sahi as SH             # noqa: E402


def vi(n):
    return B._pb_varint(n)


def fld(no, v):
    return vi(no << 3) + vi(v)


def msg(field_no, body):
    return vi((field_no << 3) | 2) + vi(len(body)) + body


class SahiFeed(unittest.TestCase):
    broker = B.ALL["sahi"]

    def test_quote_tick(self):
        q = fld(1, 12027) + fld(2, 1) + fld(3, 2) + fld(4, 122880) + fld(5, 1798108183000) + fld(6, 6463204) + fld(15, 123500) + fld(16, 123000) + fld(17, 123580) + fld(18, 122340)
        [(name, k)] = self.broker.parse(msg(3, q))
        self.assertEqual(name, "12027")
        self.assertEqual(k, {"ltp": 1228.8, "t": 1798108183.0, "vol": 6463204, "prev": 1235.0, "open": 1230.0, "high": 1235.8, "low": 1223.4})

    def test_ltp_tick_for_an_index_has_no_time(self):
        [(name, k)] = self.broker.parse(msg(2, fld(1, 10854) + fld(2, 1) + fld(3, 1) + fld(4, 2528040)))
        self.assertEqual((name, k), ("10854", {"ltp": 25280.4}))

    def test_acks_errors_and_text_carry_no_price(self):
        self.assertEqual(self.broker.parse(msg(1, bytes([8, 1, 16, 5]))), [])
        self.assertEqual(self.broker.parse(msg(5, b"\x0a\x03abc")), [])
        self.assertEqual(self.broker.parse("hello"), [])
        self.assertEqual(self.broker.parse(b""), [])

    def test_a_tick_with_no_price_is_skipped(self):
        self.assertEqual(self.broker.parse(msg(3, fld(1, 5) + fld(4, 0))), [])

    def test_subscribe_message_round_trips(self):
        top = B._pb_read(B._pb_subscribe(2, [12027, 10854, 736320]))
        inner = B._pb_read(top[1][0])
        self.assertEqual(inner[1][0], 2)                       # MODE_QUOTE
        buf, ids, j = inner[2][0], [], 0
        while j < len(buf):
            v = sh = 0
            while True:
                b = buf[j]; j += 1
                v |= (b & 0x7f) << sh; sh += 7
                if not b & 0x80:
                    break
            ids.append(v)
        self.assertEqual(ids, [12027, 10854, 736320])

    def test_broker_card_has_no_secret_and_the_two_fields(self):
        c = self.broker.card()
        self.assertEqual([f["key"] for f in c["fields"]], ["key_id", "secret"])
        self.assertTrue(c["fields"][1]["secret"])
        self.assertFalse(c["daily"])

    def test_one_sahi_key_for_the_feed_and_the_box(self):
        self.assertEqual(self.broker.ws({}, {"token": "T"}), (B.Sahi.WS, ["Authorization: Bearer T"]))
        self.assertTrue(self.broker.morning_reset)


class AngelPages(unittest.TestCase):
    def test_candidates(self):
        self.assertEqual(AP.candidates("M&M", "Mahindra & Mahindra Limited")[0], "mahindra-mahindra-ltd")
        self.assertEqual(AP.candidates("SBIN", "State Bank of India")[:2], ["state-bank-of-india-ltd", "state-bank-of-india"])
        c = AP.candidates("INDHOTEL", "The Indian Hotels Company Limited", "the-indian-hotels-company-ltd")
        self.assertIn("indian-railway-catering-tourism-corporation-ltd", AP.candidates("IRCTC", "Indian Railway Catering And Tourism Corporation Limited"))
        self.assertIn("indian-hotels-co-ltd", c)               # Angel One writes "Co", not "Company"
        self.assertNotIn("iifl-wealth-management-ltd-1568865430949", AP.candidates("360ONE", "360 ONE WAM LIMITED", "iifl-wealth-management-ltd-1568865430949"))

    def test_a_page_belongs_to_a_stock_only_if_it_names_it(self):
        self.assertTrue(AP._is_page_of("RELIANCE", "Reliance Industries Ltd (RELIANCE) " * 3))
        self.assertFalse(AP._is_page_of("RELIANCE", "Reliance Capital (RELCAPITAL) (RELIANCE)"))
        self.assertTrue(AP._is_page_of("M&M", "Mahindra (M&amp;M) " * 3))

    def test_the_f_and_o_list_ships_with_a_page_for_every_stock(self):
        import json
        pages = json.loads((AP.FLOW / "angel-pages.json").read_text())
        fno = json.loads((AP.FLOW / "fno-sectors.json").read_text())
        self.assertEqual(sorted(set(fno) - set(pages)), [])


class SahiInstruments(unittest.TestCase):
    CSV = "\n".join([
        "id,isin,symbol,company_name,series,underlying_symbol,exchange,segment,token,instrument_type,option_type,expiry_date,strike_price,lot_size,tick_size,freeze_quantity,price_precision,price_multiplier",
        '12027,INE002A01018,RELIANCE,Reliance Industries,EQ,,NSE,NSE,2885,STK,,,0.00,1,0.10,0,2,1',
        '99,INE0,M&M,"Mahindra & Mahindra, Ltd",EQ,,NSE,NSE,2031,STK,,,0.00,1,0.10,0,2,1',
        '725069,INE002A01018,RELIANCE,Reliance Industries,A,,BSE,BSE,500325,STK,,,0.00,1,0.05,0,2,1',
        '10854,,,Nifty 50,,,NSE,NSE,26000,IDX,,,0.00,0,0.00,0,0,0',
        '10829,,,Nifty Bank,,,NSE,NSE,26009,IDX,,,0.00,0,0.00,0,0,0',
        '736320,,,Sensex,,,BSE,BSE,1,IDX,,,0.00,0,0.00,0,0,0',
        '736290,,,Sensex 50,,,BSE,BSE,47,IDX,,,0.00,0,0.00,0,0,0',
    ])

    def test_stocks_and_indices(self):
        self.assertEqual(SH.parse_instruments(self.CSV), {"RELIANCE": 12027, "M&M": 99})
        self.assertEqual(SH.parse_indices(self.CSV), {"NIFTY": 10854, "BANKNIFTY": 10829, "SENSEX": 736320})


if __name__ == "__main__":
    unittest.main()
