#!/usr/bin/env python3
"""Pack HTML5 character references by initial for the portable note decoder."""
from collections import defaultdict
from pathlib import Path
import html.entities
import json

names = html.entities.html5
groups: dict[str, dict[str, list[str]]] = defaultdict(lambda: defaultdict(list))
for key, value in sorted(names.items()):
    if not key.endswith(';'):
        assert names[key + ';'] == value
        continue
    name = key[:-1]
    assert name.isascii() and name.isalnum() and name[0].isalpha()
    assert '\f' not in value
    # Bare names are valid only for the HTML legacy set.
    groups[name[0]][value].append(('!' if name in names else '') + name[1:])

packed = {
    initial: '\f'.join(f'{",".join(keys)}={value}' for value, keys in values.items())
    for initial, values in groups.items()
}
output = Path(__file__).resolve().parents[1] / 'src/notes/html-entity-data.json'
output.write_text(json.dumps(packed, ensure_ascii=False, indent=1) + '\n')
