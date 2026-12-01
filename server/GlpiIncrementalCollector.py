#!/usr/bin/env python3
"""Coletor GLPI somente leitura com cache SQLite e sincronizacao incremental.

O modo completo cria a fotografia inicial. O modo incremental descobre os IDs
das opcoes de pesquisa de Ticket.date_mod e Ticket.id, busca apenas chamados
modificados desde o ultimo sucesso (com sobreposicao) e renova os vinculos dos
chamados afetados. A saida preserva o contrato consumido por
Analyze-GlpiExecutive.mjs.
"""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import json
import os
import re
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Iterable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


DEFAULT_GLPI_TIMEZONE = "America/Sao_Paulo"
INCREMENTAL_CURSOR = "incremental_started_at_indexed"


TICKET_FIELDS = (
    "id", "entities_id", "name", "date", "date_mod", "closedate",
    "solvedate", "takeintoaccountdate", "status", "type", "urgency",
    "impact", "priority", "itilcategories_id", "requesttypes_id",
    "locations_id", "slas_id_tto", "slas_id_ttr", "olas_id_tto",
    "olas_id_ttr", "time_to_own", "time_to_resolve",
    "internal_time_to_own", "internal_time_to_resolve",
    "waiting_duration", "close_delay_stat", "solve_delay_stat",
    "takeintoaccount_delay_stat", "actiontime", "validation_percent",
    "global_validation", "users_id_recipient", "is_deleted",
)

COLLECTION_SPECS: dict[str, dict[str, Any]] = {
    "Ticket": {"label": "Chamados", "fields": TICKET_FIELDS, "parent": None},
    "Group_Ticket": {
        "label": "Grupos vinculados aos chamados",
        "fields": ("id", "tickets_id", "groups_id", "type"),
        "parent": "tickets_id",
    },
    "Ticket_User": {
        "label": "Papeis de usuarios nos chamados",
        "fields": ("id", "tickets_id", "users_id", "type", "use_notification"),
        "parent": "tickets_id",
    },
    "User": {
        "label": "Nomes de exibicao dos tecnicos",
        "fields": ("id", "name", "realname", "firstname", "is_active", "is_deleted"),
        "parent": None,
    },
    "Group_User": {
        "label": "Vinculos entre tecnicos e grupos",
        "fields": ("id", "users_id", "groups_id", "is_dynamic", "is_manager", "is_userdelegate"),
        "parent": None,
    },
    "TicketValidation": {
        "label": "Aprovacoes",
        "fields": ("id", "tickets_id", "users_id", "users_id_validate", "status", "submission_date", "validation_date"),
        "parent": "tickets_id",
    },
    "TicketTask": {
        "label": "Tarefas",
        "fields": ("id", "tickets_id", "users_id", "groups_id", "taskcategories_id", "date", "begin", "end", "actiontime", "state", "is_private"),
        "parent": "tickets_id",
    },
    "ITILFollowup": {
        "label": "Acompanhamentos",
        "fields": ("id", "itemtype", "items_id", "date", "date_mod", "users_id", "requesttypes_id", "is_private", "sourceitems_id", "sourceof_items_id"),
        "parent": "items_id",
    },
    "ITILSolution": {
        "label": "Solucoes",
        "fields": ("id", "itemtype", "items_id", "solutiontypes_id", "date_creation", "date_mod", "users_id", "status"),
        "parent": "items_id",
    },
    "TicketSatisfaction": {
        "label": "Pesquisas de satisfacao",
        "fields": ("id", "tickets_id", "type", "date_begin", "date_answered", "satisfaction"),
        "parent": "tickets_id",
    },
    "TicketCost": {
        "label": "Custos",
        "fields": ("id", "tickets_id", "name", "begin_date", "end_date", "actiontime", "cost_time", "cost_fixed", "cost_material", "budgets_id"),
        "parent": "tickets_id",
    },
    "Item_Ticket": {
        "label": "Ativos vinculados",
        "fields": ("id", "tickets_id", "items_id", "itemtype"),
        "parent": "tickets_id",
    },
    "Problem_Ticket": {
        "label": "Problemas vinculados",
        "fields": ("id", "tickets_id", "problems_id"),
        "parent": "tickets_id",
    },
    "Change_Ticket": {
        "label": "Mudancas vinculadas",
        "fields": ("id", "tickets_id", "changes_id"),
        "parent": "tickets_id",
    },
}

CONFIG_SPECS: dict[str, tuple[str, ...]] = {
    "ITILCategory": ("id", "name", "completename", "groups_id", "is_active", "is_deleted"),
    "Group": ("id", "name", "completename", "is_active", "is_deleted"),
    "RequestType": ("id", "name", "is_active", "is_helpdesk_default"),
    "SLA": ("id", "name", "type", "number_time", "definition_time", "calendars_id", "is_active"),
    "OLA": ("id", "name", "type", "number_time", "definition_time", "calendars_id", "is_active"),
}

RELATION_TYPES = tuple(
    key for key, spec in COLLECTION_SPECS.items()
    if key not in {"Ticket", "User", "Group_User"} and spec["parent"]
)


def utc_now() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


def iso_z(value: dt.datetime | None = None) -> str:
    value = value or utc_now()
    return value.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")


def resolve_glpi_timezone(name: str) -> dt.tzinfo:
    if name == "UTC":
        return dt.timezone.utc
    try:
        return ZoneInfo(name)
    except ZoneInfoNotFoundError:
        # Windows can ship Python without IANA data. This cursor is for current
        # collections, for which São Paulo uses UTC-03:00.
        if name == DEFAULT_GLPI_TIMEZONE:
            return dt.timezone(dt.timedelta(hours=-3), name)
        raise ValueError(f"Fuso do GLPI indisponivel: {name}. Verifique a configuracao e os dados de fuso do Python.") from None


def select_fields(item: dict[str, Any], fields: Iterable[str]) -> dict[str, Any]:
    return {field: item[field] for field in fields if field in item}


def int_value(value: Any) -> int | None:
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, int):
        return value
    match = re.search(r"\d+", str(value or ""))
    return int(match.group(0)) if match else None


class ApiError(RuntimeError):
    def __init__(self, status: int | None, message: str):
        self.status = status
        super().__init__(message)


class GlpiClient:
    def __init__(self, base_url: str, app_token: str, user_token: str, page_size: int = 200,
                 timezone: str = DEFAULT_GLPI_TIMEZONE):
        self.base_url = base_url.rstrip("/")
        self.app_token = app_token
        self.user_token = user_token
        self.session_token: str | None = None
        self.page_size = page_size
        self.timezone = resolve_glpi_timezone(timezone)

    def __enter__(self) -> "GlpiClient":
        response = self.request_json(
            "initSession",
            session_required=False,
            authorization=f"user_token {self.user_token}",
        )
        self.session_token = response.get("session_token") if isinstance(response, dict) else None
        if not self.session_token:
            raise ApiError(None, "O GLPI nao retornou Session-Token.")
        return self

    def __exit__(self, exc_type, exc, traceback) -> None:
        if self.session_token:
            try:
                self.request_json("killSession")
            except Exception:
                pass
        self.session_token = None

    def request_json(
        self,
        endpoint: str,
        params: dict[str, Any] | None = None,
        *,
        session_required: bool = True,
        authorization: str | None = None,
    ) -> Any:
        query = urllib.parse.urlencode(params or {}, doseq=True)
        url = f"{self.base_url}/{endpoint.lstrip('/')}"
        if query:
            url += "?" + query
        headers = {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "App-Token": self.app_token,
        }
        if authorization:
            headers["Authorization"] = authorization
        if session_required:
            if not self.session_token:
                raise ApiError(None, "Sessao GLPI nao iniciada.")
            headers["Session-Token"] = self.session_token
        request = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                raw = response.read().decode("utf-8-sig")
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as error:
            detail = error.read().decode("utf-8", "replace")
            # Nunca incluir cabecalhos ou tokens na mensagem.
            raise ApiError(error.code, f"HTTP {error.code} em {endpoint}: {detail[:500]}") from None
        except urllib.error.URLError as error:
            raise ApiError(None, f"Falha de rede em {endpoint}: {error.reason}") from None

    def get_all(self, itemtype: str, fields: Iterable[str], extra: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        output: list[dict[str, Any]] = []
        start = 0
        while True:
            params = {
                "range": f"{start}-{start + self.page_size - 1}",
                "expand_dropdowns": "false",
                "get_hateoas": "false",
            }
            params.update(extra or {})
            payload = self.request_json(f"{itemtype}/", params)
            batch = payload if isinstance(payload, list) else ([payload] if isinstance(payload, dict) else [])
            output.extend(select_fields(item, fields) for item in batch)
            if len(batch) < self.page_size:
                break
            start += self.page_size
        return output

    def get_item(self, itemtype: str, item_id: int, fields: Iterable[str]) -> dict[str, Any] | None:
        try:
            payload = self.request_json(
                f"{itemtype}/{item_id}",
                {"expand_dropdowns": "false", "get_hateoas": "false", "with_deleted": "true"},
            )
            return select_fields(payload, fields) if isinstance(payload, dict) else None
        except ApiError as error:
            if error.status in {404, 410}:
                return None
            raise

    def get_ticket_relations(self, ticket_id: int, itemtype: str) -> list[dict[str, Any]]:
        spec = COLLECTION_SPECS[itemtype]
        fields = spec["fields"]
        output: list[dict[str, Any]] = []
        start = 0
        try:
            while True:
                payload = self.request_json(
                    f"Ticket/{ticket_id}/{itemtype}",
                    {
                        "range": f"{start}-{start + self.page_size - 1}",
                        "expand_dropdowns": "false",
                        "get_hateoas": "false",
                    },
                )
                batch = payload if isinstance(payload, list) else ([payload] if isinstance(payload, dict) else [])
                output.extend(select_fields(item, fields) for item in batch)
                if len(batch) < self.page_size:
                    return self._filter_relation(output, ticket_id, itemtype)
                start += self.page_size
        except ApiError as error:
            if error.status not in {400, 404, 405}:
                raise

        parent_field = spec["parent"]
        extra: dict[str, Any] = {f"searchText[{parent_field}]": ticket_id}
        if itemtype in {"ITILFollowup", "ITILSolution"}:
            extra["searchText[itemtype]"] = "Ticket"
        return self._filter_relation(self.get_all(itemtype, fields, extra), ticket_id, itemtype)

    @staticmethod
    def _filter_relation(items: list[dict[str, Any]], ticket_id: int, itemtype: str) -> list[dict[str, Any]]:
        parent_field = COLLECTION_SPECS[itemtype]["parent"]
        return [
            item for item in items
            if int_value(item.get(parent_field)) == ticket_id
            and (itemtype not in {"ITILFollowup", "ITILSolution"} or not item.get("itemtype") or item.get("itemtype") == "Ticket")
        ]

    def get_user_groups(self, user_id: int) -> list[dict[str, Any]]:
        fields = COLLECTION_SPECS["Group_User"]["fields"]
        try:
            payload = self.request_json(
                f"User/{user_id}/Group_User",
                {"range": f"0-{self.page_size - 1}", "expand_dropdowns": "false", "get_hateoas": "false"},
            )
            batch = payload if isinstance(payload, list) else ([payload] if isinstance(payload, dict) else [])
            return [select_fields(item, fields) for item in batch if int_value(item.get("users_id")) == user_id]
        except ApiError as error:
            if error.status not in {400, 404, 405}:
                raise
        return [
            item for item in self.get_all("Group_User", fields, {"searchText[users_id]": user_id})
            if int_value(item.get("users_id")) == user_id
        ]

    def changed_ticket_ids(self, since: dt.datetime) -> list[int]:
        cutoff = since.astimezone(self.timezone).strftime("%Y-%m-%d %H:%M:%S")
        options = self.request_json("listSearchOptions/Ticket", {"raw": "true"})
        if not isinstance(options, dict):
            raise RuntimeError("listSearchOptions/Ticket retornou formato inesperado.")

        own_table = "glpi_tickets"
        id_option = None
        modified_option = None
        for key, option in options.items():
            if not str(key).isdigit() or not isinstance(option, dict):
                continue
            field = str(option.get("field") or "").lower()
            table = str(option.get("table") or "").lower()
            uid = str(option.get("uid") or "").lower()
            if field == "id" and (table == own_table or uid == "ticket.id"):
                id_option = int(key)
            if field == "date_mod" and (table == own_table or uid == "ticket.date_mod"):
                modified_option = int(key)
        if id_option is None or modified_option is None:
            raise RuntimeError("Nao foi possivel descobrir Ticket.id e Ticket.date_mod nas opcoes de pesquisa.")

        found: set[int] = set()
        start = 0
        while True:
            payload = self.request_json(
                "search/Ticket/",
                {
                    "criteria[0][field]": modified_option,
                    "criteria[0][searchtype]": "morethan",
                    "criteria[0][value]": cutoff,
                    "forcedisplay[0]": id_option,
                    "forcedisplay[1]": modified_option,
                    "sort": modified_option,
                    "order": "ASC",
                    "range": f"{start}-{start + self.page_size - 1}",
                    "reset": "reset",
                    "withindexes": "true",
                },
            )
            if not isinstance(payload, dict):
                raise RuntimeError("A busca incremental retornou um formato inesperado.")
            total = int_value(payload.get("totalcount"))
            rows = payload.get("data") or {}
            if total is None or (not rows and total > start):
                raise RuntimeError("A busca incremental retornou uma pagina incompleta.")
            if rows and (not isinstance(rows, dict) or any(not re.fullmatch(r"[1-9][0-9]*", key) for key in rows)):
                raise RuntimeError("A busca incremental nao retornou os IDs como chaves dos resultados.")
            found.update(int(key) for key in rows)
            start += len(rows)
            if start >= total:
                break
        print(f"Chamados modificados desde {cutoff} ({self.timezone}): {len(found)}")
        return sorted(found)


class Store:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.connection = sqlite3.connect(path)
        self.connection.execute("PRAGMA journal_mode=WAL")
        self.connection.execute("PRAGMA synchronous=FULL")
        self.connection.executescript(
            """
            CREATE TABLE IF NOT EXISTS items (
                itemtype TEXT NOT NULL,
                item_id INTEGER NOT NULL,
                parent_ticket_id INTEGER,
                payload TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (itemtype, item_id)
            );
            CREATE INDEX IF NOT EXISTS idx_items_parent
                ON items(itemtype, parent_ticket_id);
            CREATE TABLE IF NOT EXISTS metadata (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS endpoint_status (
                itemtype TEXT PRIMARY KEY,
                supported INTEGER NOT NULL,
                error TEXT,
                checked_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS runs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                started_at TEXT NOT NULL,
                finished_at TEXT,
                mode TEXT NOT NULL,
                status TEXT NOT NULL,
                changed_tickets INTEGER NOT NULL DEFAULT 0,
                error TEXT
            );
            """
        )

    def close(self) -> None:
        self.connection.close()

    def get_meta(self, key: str) -> str | None:
        row = self.connection.execute("SELECT value FROM metadata WHERE key = ?", (key,)).fetchone()
        return row[0] if row else None

    def set_meta(self, key: str, value: str) -> None:
        self.connection.execute(
            "INSERT INTO metadata(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, value),
        )

    def begin_run(self, mode: str) -> int:
        cursor = self.connection.execute(
            "INSERT INTO runs(started_at, mode, status) VALUES(?, ?, 'running')",
            (iso_z(), mode),
        )
        self.connection.commit()
        return int(cursor.lastrowid)

    def finish_run(self, run_id: int, status: str, changed: int = 0, error: str | None = None) -> None:
        self.connection.execute(
            "UPDATE runs SET finished_at=?, status=?, changed_tickets=?, error=? WHERE id=?",
            (iso_z(), status, changed, error, run_id),
        )
        self.connection.commit()

    def replace_type(self, itemtype: str, items: Iterable[dict[str, Any]]) -> None:
        self.connection.execute("DELETE FROM items WHERE itemtype=?", (itemtype,))
        self.upsert_many(itemtype, items)

    def upsert_many(self, itemtype: str, items: Iterable[dict[str, Any]]) -> None:
        parent_field = COLLECTION_SPECS.get(itemtype, {}).get("parent")
        rows = []
        now = iso_z()
        for item in items:
            item_id = int_value(item.get("id"))
            if item_id is None:
                continue
            parent_id = int_value(item.get(parent_field)) if parent_field else None
            rows.append((itemtype, item_id, parent_id, json.dumps(item, ensure_ascii=False, separators=(",", ":")), now))
        self.connection.executemany(
            """
            INSERT INTO items(itemtype,item_id,parent_ticket_id,payload,updated_at)
            VALUES(?,?,?,?,?)
            ON CONFLICT(itemtype,item_id) DO UPDATE SET
                parent_ticket_id=excluded.parent_ticket_id,
                payload=excluded.payload,
                updated_at=excluded.updated_at
            """,
            rows,
        )

    def replace_ticket_relations(self, ticket_id: int, itemtype: str, items: list[dict[str, Any]]) -> None:
        self.connection.execute(
            "DELETE FROM items WHERE itemtype=? AND parent_ticket_id=?",
            (itemtype, ticket_id),
        )
        self.upsert_many(itemtype, items)

    def delete_ticket(self, ticket_id: int) -> None:
        self.connection.execute("DELETE FROM items WHERE itemtype='Ticket' AND item_id=?", (ticket_id,))
        self.connection.execute("DELETE FROM items WHERE parent_ticket_id=?", (ticket_id,))

    def items(self, itemtype: str) -> list[dict[str, Any]]:
        rows = self.connection.execute(
            "SELECT payload FROM items WHERE itemtype=? ORDER BY item_id",
            (itemtype,),
        ).fetchall()
        return [json.loads(row[0]) for row in rows]

    def mark_endpoint(self, itemtype: str, supported: bool, error: str | None = None) -> None:
        self.connection.execute(
            """
            INSERT INTO endpoint_status(itemtype,supported,error,checked_at)
            VALUES(?,?,?,?)
            ON CONFLICT(itemtype) DO UPDATE SET
                supported=excluded.supported,error=excluded.error,checked_at=excluded.checked_at
            """,
            (itemtype, 1 if supported else 0, error, iso_z()),
        )

    def endpoint(self, itemtype: str) -> tuple[bool, str | None]:
        row = self.connection.execute(
            "SELECT supported,error FROM endpoint_status WHERE itemtype=?",
            (itemtype,),
        ).fetchone()
        return (bool(row[0]), row[1]) if row else (True, None)


def full_sync(client: GlpiClient, store: Store) -> int:
    total_tickets = 0
    with store.connection:
        for itemtype, spec in COLLECTION_SPECS.items():
            try:
                items = client.get_all(itemtype, spec["fields"])
                if itemtype == "User":
                    technician_ids = {
                        int_value(link.get("users_id"))
                        for link in store.items("Ticket_User")
                        if int_value(link.get("type")) == 2
                    }
                    items = [item for item in items if int_value(item.get("id")) in technician_ids]
                elif itemtype == "Group_User":
                    technician_ids = {int_value(user.get("id")) for user in store.items("User")}
                    items = [item for item in items if int_value(item.get("users_id")) in technician_ids]
                store.replace_type(itemtype, items)
                store.mark_endpoint(itemtype, True)
                if itemtype == "Ticket":
                    total_tickets = len(items)
                print(f"{itemtype}: {len(items)}")
            except ApiError as error:
                if itemtype == "Ticket":
                    raise
                store.mark_endpoint(itemtype, False, str(error))
                print(f"{itemtype}: indisponivel ({error})")
    return total_tickets


def incremental_sync(client: GlpiClient, store: Store, overlap_minutes: int) -> int:
    cursor = store.get_meta(INCREMENTAL_CURSOR)
    if not cursor:
        raise RuntimeError("Cursor incremental ausente; execute uma coleta completa.")
    since = dt.datetime.fromisoformat(cursor) - dt.timedelta(minutes=overlap_minutes)
    ticket_ids = client.changed_ticket_ids(since)
    with store.connection:
        for index, ticket_id in enumerate(ticket_ids, start=1):
            ticket = client.get_item("Ticket", ticket_id, TICKET_FIELDS)
            if ticket is None:
                store.delete_ticket(ticket_id)
                continue
            store.upsert_many("Ticket", [ticket])
            for itemtype in RELATION_TYPES:
                try:
                    items = client.get_ticket_relations(ticket_id, itemtype)
                    store.replace_ticket_relations(ticket_id, itemtype, items)
                    store.mark_endpoint(itemtype, True)
                except ApiError as error:
                    # Mantem a fotografia anterior se um endpoint opcional falhar.
                    store.mark_endpoint(itemtype, False, str(error))
            technician_ids = {
                int_value(link.get("users_id"))
                for link in store.connection.execute(
                    "SELECT payload FROM items WHERE itemtype='Ticket_User' AND parent_ticket_id=?",
                    (ticket_id,),
                ).fetchall()
                for link in [json.loads(link[0])]
                if int_value(link.get("type")) == 2
            }
            for user_id in sorted(value for value in technician_ids if value):
                user = client.get_item("User", user_id, COLLECTION_SPECS["User"]["fields"])
                if user:
                    store.upsert_many("User", [user])
                groups = client.get_user_groups(user_id)
                store.connection.execute(
                    "DELETE FROM items WHERE itemtype='Group_User' AND json_extract(payload,'$.users_id')=?",
                    (user_id,),
                )
                store.upsert_many("Group_User", groups)
            print(f"Ticket {ticket_id} atualizado ({index}/{len(ticket_ids)})")
        store.mark_endpoint("Ticket", True)
    return len(ticket_ids)


def refresh_configuration(client: GlpiClient, inventory_path: Path) -> None:
    collections: dict[str, Any] = {}
    raw_collections: dict[str, Any] = {}
    for itemtype, fields in CONFIG_SPECS.items():
        try:
            items = client.get_all(itemtype, fields)
            entry = {"label": itemtype, "supported": True, "count": len(items), "error": None, "items": items}
        except ApiError as error:
            entry = {"label": itemtype, "supported": False, "count": 0, "error": str(error), "items": []}
        collections[itemtype] = entry
        raw_collections[itemtype] = entry
    payload = {
        "generated_at": iso_z(),
        "collections": collections,
        "raw_collections": raw_collections,
    }
    atomic_json_write(inventory_path, payload, pretty=True)


def export_dataset(store: Store, output_path: Path, base_url: str) -> None:
    collections: dict[str, Any] = {}
    for itemtype, spec in COLLECTION_SPECS.items():
        items = store.items(itemtype)
        supported, error = store.endpoint(itemtype)
        collections[itemtype] = {
            "label": spec["label"],
            "supported": supported,
            "count": len(items),
            "error": error,
            "items": items,
        }
    payload = {
        "generated_at": store.get_meta("last_success_at") or iso_z(),
        "source": base_url,
        "scope": "Fotografia gerencial somente leitura. Inclui somente nomes de exibicao dos tecnicos vinculados. Sem conteudo, comentarios, anexos ou e-mails.",
        "configuration_inventory": "runtime/glpi-configuration-inventory.json",
        "collections": collections,
    }
    atomic_json_write(output_path, payload, pretty=False)


def atomic_json_write(path: Path, payload: Any, *, pretty: bool) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    text = json.dumps(payload, ensure_ascii=False, indent=2 if pretty else None, separators=None if pretty else (",", ":"))
    temporary.write_text(text, encoding="utf-8")
    os.replace(temporary, path)


def determine_mode(store: Store, requested: str, reconciliation_hours: int) -> str:
    if not store.get_meta(INCREMENTAL_CURSOR):
        return "full"
    if requested in {"full", "incremental"}:
        return requested
    if not store.get_meta("last_success_at"):
        return "full"
    last_full = store.get_meta("last_full_at")
    if not last_full:
        return "full"
    parsed = dt.datetime.fromisoformat(last_full.replace("Z", "+00:00"))
    return "full" if utc_now() - parsed >= dt.timedelta(hours=reconciliation_hours) else "incremental"


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--database", required=True, type=Path)
    parser.add_argument("--dataset", required=True, type=Path)
    parser.add_argument("--inventory", required=True, type=Path)
    parser.add_argument("--mode", choices=("auto", "full", "incremental"), default="auto")
    parser.add_argument("--overlap-minutes", type=int, default=2)
    parser.add_argument("--full-reconciliation-hours", type=int, default=24)
    parser.add_argument("--page-size", type=int, default=200)
    parser.add_argument("--timezone", default=DEFAULT_GLPI_TIMEZONE)
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    app_token = os.environ.get("GLPI_APP_TOKEN", "").strip()
    user_token = os.environ.get("GLPI_USER_TOKEN", "").strip()
    if not app_token or not user_token:
        print("GLPI_APP_TOKEN e GLPI_USER_TOKEN devem ser fornecidos pelo processo seguro.", file=sys.stderr)
        return 2
    for token_name, token_value in (("App-Token", app_token), ("User-Token", user_token)):
        if any(ord(char) < 0x21 or ord(char) > 0x7E for char in token_value):
            print(
                f"{token_name} contem espaco, quebra de linha ou caractere nao imprimivel; "
                "configure novamente copiando somente o valor do token.",
                file=sys.stderr,
            )
            return 2
    if not args.base_url.lower().startswith("https://"):
        print("AVISO: o GLPI usa HTTP; os tokens trafegam sem criptografia na rede interna.", file=sys.stderr)
    store = Store(args.database)
    mode = determine_mode(store, args.mode, args.full_reconciliation_hours)
    run_id = store.begin_run(mode)
    try:
        collection_started = iso_z()
        with GlpiClient(args.base_url, app_token, user_token, args.page_size, args.timezone) as client:
            changed = full_sync(client, store) if mode == "full" else incremental_sync(client, store, args.overlap_minutes)
            refresh_configuration(client, args.inventory)
        completed = iso_z()
        with store.connection:
            store.set_meta("last_success_at", completed)
            if mode == "full":
                store.set_meta("last_full_at", completed)
        export_dataset(store, args.dataset, args.base_url)
        with store.connection:
            store.set_meta(INCREMENTAL_CURSOR, collection_started)
        store.finish_run(run_id, "success", changed)
        print(json.dumps({"status": "success", "mode": mode, "changed_tickets": changed, "completed_at": completed}))
        return 0
    except Exception as error:
        store.finish_run(run_id, "failed", 0, str(error)[:2000])
        print(f"Coleta falhou: {error}", file=sys.stderr)
        return 1
    finally:
        store.close()
        app_token = ""
        user_token = ""


if __name__ == "__main__":
    raise SystemExit(main())

