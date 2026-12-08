"""Regenerates qr-fixtures.json with the reference `qrcode` Python library (byte mode, fixed
versions chosen by fit, no border):

    uv run --no-project --with qrcode python -I qr-fixtures.py qr-fixtures.json
"""
import json
import sys

import qrcode
from qrcode.util import QRData, MODE_8BIT_BYTE

LEVELS = {
    'L': qrcode.constants.ERROR_CORRECT_L,
    'M': qrcode.constants.ERROR_CORRECT_M,
    'Q': qrcode.constants.ERROR_CORRECT_Q,
    'H': qrcode.constants.ERROR_CORRECT_H,
}

cases = [
    ('https://box.tail1234.ts.net', 'M'),
    ('https://opentruffle.local:7443', 'L'),
    ('hello', 'H'),
    ('https://very-long-hostname-for-a-box.tailnet-name-0123456789.ts.net/onboarding?step=remote', 'Q'),
    ('x' * 180, 'M'),
    ('Ünïcødé ✓ https://box.ts.net', 'M'),
    ('https://example.ts.net/' + 'a' * 300, 'L'),
]
out = []
for text, err in cases:
    q = qrcode.QRCode(error_correction=LEVELS[err], border=0)
    q.add_data(QRData(text.encode('utf-8'), mode=MODE_8BIT_BYTE), optimize=0)
    q.make(fit=True)
    rows = [''.join('1' if c else '0' for c in row) for row in q.get_matrix()]
    mask = q.best_mask_pattern() if q.mask_pattern is None else q.mask_pattern
    out.append({'text': text, 'ecc': err, 'version': q.version, 'mask': mask, 'rows': rows})
json.dump(out, open(sys.argv[1], 'w'), ensure_ascii=False)
