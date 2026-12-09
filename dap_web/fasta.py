"""Accept the web FASTA formats and normalize them for the TAP CLI."""

AMINO_ACIDS = frozenset("ACDEFGHIKLMNPQRSTVWY")


def pair_fasta(vh, vl):
    return f">H\n{vh.upper()}\n>L\n{vl.upper()}\n".encode("ascii")


def _domain(text, label, chain):
    sequence = "".join(text.split())
    if not sequence:
        raise ValueError(f"{label}. Отсутствует последовательность {chain}.")
    if not sequence.isascii() or not set(sequence.upper()).issubset(AMINO_ACIDS):
        raise ValueError(f"{label}. В {chain} допустимы только стандартные однобуквенные обозначения аминокислот.")
    return sequence


def parse_fasta(payload, sample_name):
    """Return (named upload, [(display name, canonical paired FASTA), ...])."""
    try:
        text = payload.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise ValueError("Загрузите текстовый FASTA в кодировке UTF-8.") from None

    records = []
    for line_number, line in enumerate(text.splitlines(), start=1):
        line = line.strip()
        if not line:
            continue
        if line.startswith(">"):
            name = line[1:].strip()
            if not name:
                raise ValueError(f"Добавьте имя после > в строке {line_number}.")
            records.append((name, []))
        elif not records:
            raise ValueError(f"Перед последовательностью в строке {line_number} нужен заголовок с >.")
        else:
            records[-1][1].append(line)
    if not records:
        raise ValueError("В файле FASTA нет записей.")

    entries = [(name, "".join(lines)) for name, lines in records]
    identifiers = {name.split()[0]: sequence for name, sequence in entries}
    if len(entries) == 2 and identifiers.keys() == {"H", "L"} and all(":" not in value for value in identifiers.values()):
        vh = _domain(identifiers["H"], "Запись >H", "VH")
        vl = _domain(identifiers["L"], "Запись >L", "VL")
        return False, [(sample_name, pair_fasta(vh, vl))]

    clones = []
    for name, sequence in entries:
        label = f"Клон «{name[:128]}»"
        if sequence.count(":") != 1:
            raise ValueError(f"{label}. Нужен один разделитель : между VH и VL.")
        vh, vl = sequence.split(":")
        clones.append((name, pair_fasta(_domain(vh, label, "VH"), _domain(vl, label, "VL"))))
    return True, clones
