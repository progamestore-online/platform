"""Prepare and verify a game-state import from an Influenca SQLite export."""


from __future__ import annotations
import argparse
import os
import sqlite3
from pathlib import Path


def prepare(source_path: Path, output_path: Path) -> dict[str, int]:
    migration = Path(__file__).with_name("migrations") / "0001_game_state.sql"
    with sqlite3.connect(source_path.resolve().as_uri() + "?mode=ro", uri=True) as source:
        with sqlite3.connect(":memory:") as target:
            target.execute("PRAGMA foreign_keys = ON")
            target.executescript(migration.read_text())
            return copy_tables(source, target, output_path)


def copy_tables(source: sqlite3.Connection, target: sqlite3.Connection, output: Path) -> dict[str, int]:
    tables = target.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY rowid"
    )
    statements = []
    counts = {}
    for (table,) in tables:
        schema = target.execute(f'PRAGMA table_info("{table}")').fetchall()
        columns = [row[1] for row in schema]
        primary_key = [index for index, row in enumerate(schema) if row[5]]
        quoted_columns = ", ".join(f'"{column}"' for column in columns)
        # Source qualification makes a missing column fail explicitly.
        source_columns = ", ".join(f'src."{column}"' for column in columns)
        rows = source.execute(f'SELECT {source_columns} FROM "{table}" AS src')
        insert = f'INSERT INTO "{table}" ({quoted_columns}) VALUES '
        count = 0
        for row in rows:
            placeholders = ", ".join("?" for _ in row)
            target.execute(f"{insert}({placeholders})", row)
            literals = [sql_literal(target, value) for value in row]
            large_text = [
                index for index, literal in enumerate(literals) if len(literal.encode()) > 8192
            ]
            for index in large_text:
                if index in primary_key or not isinstance(row[index], str):
                    raise ValueError(f"Unsupported large value in {table}.{columns[index]}")
                literals[index] = "''"
            statements.append(f"{insert}({', '.join(literals)});")
            if large_text:
                match = " AND ".join(
                    f'"{columns[index]}" = {literals[index]}' for index in primary_key
                )
                for index in large_text:
                    column = f'"{columns[index]}"'
                    value = row[index]
                    for offset in range(0, len(value), 8192):
                        part = sql_literal(target, value[offset:offset + 8192])
                        statements.append(
                            f'UPDATE "{table}" SET {column} = {column} || {part} WHERE {match};'
                        )
            count += 1
        counts[table] = count
    if target.execute("PRAGMA foreign_key_check").fetchone():
        raise ValueError("The imported game state has invalid foreign keys.")
    descriptor = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as sql:
        sql.write("\n".join(statements) + "\n")
    return counts


def sql_literal(db: sqlite3.Connection, value) -> str:
    if isinstance(value, str) and "\0" in value:
        return "CAST(X'" + value.encode().hex() + "' AS TEXT)"
    return str(db.execute("SELECT quote(?)", (value,)).fetchone()[0])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("output", type=Path)
    arguments = parser.parse_args()
    for name, count in prepare(arguments.snapshot, arguments.output).items():
        print(f"{name}: {count}")
