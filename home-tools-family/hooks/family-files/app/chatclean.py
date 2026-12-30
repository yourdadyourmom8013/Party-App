"""Real deletion of chat messages (0.4.0, extended in 0.5.0): "Delete for everyone" and disappearing messages.

What "deleted" means here:
- The message row is DELETEd from the database (not hidden, not flagged). SQLite's secure_delete is switched on for
  the delete, so the freed space is overwritten with zeros, and the write-ahead log is folded back into the main
  file straight afterwards (otherwise the old text would sit in the main file until the next fold).
- A picture that no other message uses is removed too: its row, its upload records, and its file (overwritten with
  zeros before it is unlinked).
- Only an id is remembered, for up to 30 days ("chat_gone"): phones that were offline use it to drop their copy.
  No text, no name, no picture id.

What it does NOT do (said plainly to the family): it cannot reach copies that already exist elsewhere: the app's
own checked database copies (kept on purpose), the Umbrel's SSD backups, a phone's own temporary cache, or a
notification already shown on a lock screen.

0.5.0: a message's emoji reactions and read receipts (ids only) are erased with it, and so is the record that its
author was told about a reaction. A GIF removed from the family GIF collection is erased the same way
(erase_collection_gif). Every new table is optional here, so this file also runs on an older database.

This module is also used, unchanged, by the 0.5.1 rollback package (the 0.4.0 app), so that reactions and read
receipts of messages deleted or expired while rolled back are still erased.
"""
import os
import time

import common as c

TTL = {"off": 0, "1d": 86400, "1w": 7 * 86400, "1m": 30 * 86400}
TOMB_KEEP_S = 30 * 86400
BATCH = 400
on_change = lambda: None   # api.py sets this to its "something changed" signal so open phones refresh
_need_checkpoint = [False]


def tables(conn):
    return {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()}


def _zero_and_remove(path):
    try:
        size = os.path.getsize(path)
        with open(path, "r+b") as f:
            f.write(b"\0" * size)
            f.flush()
            os.fsync(f.fileno())
    except OSError:
        pass
    try:
        os.remove(path)
    except OSError:
        pass


def checkpoint(conn):
    """Fold the write-ahead log back into the main file so deleted text is not left in it. Retried later if busy."""
    try:
        busy = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0]
        _need_checkpoint[0] = bool(busy)
    except Exception:  # never let cleanup take the app down
        _need_checkpoint[0] = True


def erase(conn, table, chat_id, rows):
    """Delete messages for real. `rows` = [(message_id, image_id)]; the caller holds the database lock.
    table is 'messages' (the family chat) or 'room_messages'. Returns how many messages were deleted."""
    if not rows:
        return 0
    assert table in ("messages", "room_messages")
    have = tables(conn)
    conn.execute("PRAGMA secure_delete = ON")
    files = []
    n = 0
    try:
        for i in range(0, len(rows), BATCH):
            part = rows[i:i + BATCH]
            ids = [r[0] for r in part]
            q = ",".join("?" * len(ids))
            n += conn.execute(f"DELETE FROM {table} WHERE id IN ({q})", ids).rowcount
            if "reactions" in have:
                conn.execute(f"DELETE FROM reactions WHERE chat_id = ? AND msg_id IN ({q})", [chat_id] + ids)
            if "read_receipts" in have:
                conn.execute(f"DELETE FROM read_receipts WHERE chat_id = ? AND msg_id IN ({q})", [chat_id] + ids)
            if "sent_alerts" in have:
                conn.execute(f"DELETE FROM sent_alerts WHERE kind = 'react' AND item_id IN ({q})", ids)
            if "chat_gone" in have:
                conn.executemany("INSERT INTO chat_gone (chat_id, msg_id, gone) VALUES (?, ?, ?)", [(chat_id, x, time.time()) for x in ids])
        # pictures nobody else uses any more
        for iid in {r[1] for r in rows if r[1]}:
            used = conn.execute("SELECT 1 FROM messages WHERE image_id = ? LIMIT 1", (iid,)).fetchone()
            if not used and "room_messages" in have:
                used = conn.execute("SELECT 1 FROM room_messages WHERE image_id = ? LIMIT 1", (iid,)).fetchone()
            if not used and "gifs" in have:
                used = conn.execute("SELECT 1 FROM gifs WHERE image_id = ? LIMIT 1", (iid,)).fetchone()
            if not used and "note_images" in have:
                used = conn.execute("SELECT 1 FROM note_images WHERE image_id = ? LIMIT 1", (iid,)).fetchone()
            if used:
                continue
            img = conn.execute("SELECT sha256 FROM images WHERE id = ?", (iid,)).fetchone()
            conn.execute("DELETE FROM images WHERE id = ?", (iid,))
            if "image_uploads" in have:
                conn.execute("DELETE FROM image_uploads WHERE image_id = ?", (iid,))
            if img and not conn.execute("SELECT 1 FROM images WHERE sha256 = ? LIMIT 1", (img[0],)).fetchone():
                files.append(c.p("db", "uploads", img[0][:2], img[0] + ".jpg"))
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    for f in files:
        _zero_and_remove(f)
    checkpoint(conn)
    c.log("api", "chat_erased", count=n, pictures=len(files))   # counts only: never text, names or ids
    return n


def remove_reaction(conn, chat_id, msg_id, user_id, emoji):
    """Take back one of your own reactions (tapping it again). The caller holds the database lock and has checked
    that the person may see the chat. Erased for real like everything else here. Returns True if there was one."""
    conn.execute("PRAGMA secure_delete = ON")
    n = conn.execute("DELETE FROM reactions WHERE chat_id = ? AND msg_id = ? AND user_id = ? AND emoji = ?",
                     (chat_id, msg_id, user_id, emoji)).rowcount
    conn.commit()
    return n > 0


def erase_collection_gif(conn, gif_id):
    """Remove one GIF from the family collection for real: its row, its picture row and (if no message uses the same
    file) the file, zero-filled first. The caller holds the database lock. Returns True if it was there."""
    have = tables(conn)
    if "gifs" not in have:
        return False
    r = conn.execute("SELECT image_id FROM gifs WHERE id = ?", (gif_id,)).fetchone()
    if not r:
        return False
    iid = r[0]
    conn.execute("PRAGMA secure_delete = ON")
    files = []
    try:
        conn.execute("DELETE FROM gifs WHERE id = ?", (gif_id,))
        used = conn.execute("SELECT 1 FROM messages WHERE image_id = ? LIMIT 1", (iid,)).fetchone()
        if not used and "room_messages" in have:
            used = conn.execute("SELECT 1 FROM room_messages WHERE image_id = ? LIMIT 1", (iid,)).fetchone()
        if not used and "note_images" in have:
            used = conn.execute("SELECT 1 FROM note_images WHERE image_id = ? LIMIT 1", (iid,)).fetchone()
        if not used:
            img = conn.execute("SELECT sha256 FROM images WHERE id = ?", (iid,)).fetchone()
            conn.execute("DELETE FROM images WHERE id = ?", (iid,))
            if "image_uploads" in have:
                conn.execute("DELETE FROM image_uploads WHERE image_id = ?", (iid,))
            if img and not conn.execute("SELECT 1 FROM images WHERE sha256 = ? LIMIT 1", (img[0],)).fetchone():
                files.append(c.p("db", "uploads", img[0][:2], img[0] + ".jpg"))
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    for f in files:
        _zero_and_remove(f)
    checkpoint(conn)
    c.log("api", "gif_removed", pictures=len(files))
    return True


def remove_item_reaction(conn, kind, item_id, user_id, emoji):
    """0.6.0: take back one of your own reactions on an event, reminder or grocery item. The caller holds the database
    lock and has checked that the person may see the item. Returns True if there was one."""
    if "item_reactions" not in tables(conn):
        return False
    conn.execute("PRAGMA secure_delete = ON")
    n = conn.execute("DELETE FROM item_reactions WHERE kind = ? AND item_id = ? AND user_id = ? AND emoji = ?",
                     (kind, item_id, user_id, emoji)).rowcount
    conn.commit()
    return n > 0


def sweep_item_reactions(conn):
    """0.6.0: reactions on an event or reminder that was deleted, or a grocery item that was cleared (or that no longer
    exists), are erased for real, together with their 'already told' records. The item rows themselves are left as the
    app has always kept them. Returns how many reaction rows were erased."""
    have = tables(conn)
    if "item_reactions" not in have:
        return 0
    conds = []
    if "events" in have:
        conds.append("(kind = 'event' AND NOT EXISTS (SELECT 1 FROM events e WHERE e.id = item_id AND e.deleted_at IS NULL))")
    if "reminders" in have:
        conds.append("(kind = 'reminder' AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.id = item_id AND r.deleted_at IS NULL))")
    if "grocery" in have:
        conds.append("(kind = 'grocery' AND NOT EXISTS (SELECT 1 FROM grocery g WHERE g.id = item_id AND g.archived_at IS NULL))")
    if "calendar_todos" in have:
        conds.append("(kind = 'todo' AND NOT EXISTS (SELECT 1 FROM calendar_todos t WHERE t.id = item_id AND t.deleted_at IS NULL))")
    if "notes" in have:
        conds.append("(kind = 'note' AND NOT EXISTS (SELECT 1 FROM notes n WHERE n.id = item_id AND n.deleted_at IS NULL))")
    if not conds:
        return 0
    where = " OR ".join(conds)
    conn.execute("PRAGMA secure_delete = ON")
    if "sent_alerts" in have:
        conn.execute("DELETE FROM sent_alerts WHERE kind = 'ireact' AND item_id IN "
                     "(SELECT kind || ':' || item_id FROM item_reactions WHERE " + where + ")")
    n = conn.execute("DELETE FROM item_reactions WHERE " + where).rowcount
    if "item_read_receipts" in have:
        conn.execute("DELETE FROM item_read_receipts WHERE " + where)
    conn.commit()
    if n:
        checkpoint(conn)
    return n


def sweep(conn, lock):
    """Periodic job: delete messages older than each chat's disappearing-messages setting; forget old ids.
    Returns how many messages were deleted."""
    total = 0
    with lock:
        have = tables(conn)
        sweep_item_reactions(conn)   # 0.6.0: reactions on deleted events/reminders and cleared groceries
        if "chat_settings" not in have:
            return 0
        now = time.time()
        for chat_id, expire in conn.execute("SELECT chat_id, expire FROM chat_settings WHERE expire != 'off'").fetchall():
            ttl = TTL.get(expire, 0)
            if not ttl:
                continue
            while True:
                if chat_id == "family":
                    table, rows = "messages", conn.execute("SELECT id, image_id FROM messages WHERE created < ? LIMIT ?", (now - ttl, BATCH)).fetchall()
                elif "room_messages" in have:
                    table, rows = "room_messages", conn.execute("SELECT id, image_id FROM room_messages WHERE room_id = ? AND created < ? LIMIT ?",
                                                                (chat_id, now - ttl, BATCH)).fetchall()
                else:
                    break
                if not rows:
                    break
                total += erase(conn, table, chat_id, rows)
        if "chat_gone" in have:
            old = conn.execute("SELECT MAX(seq) FROM chat_gone WHERE gone < ?", (now - TOMB_KEEP_S,)).fetchone()[0]
            if old:
                conn.execute("DELETE FROM chat_gone WHERE seq <= ?", (old,))
                conn.execute("INSERT INTO meta (k, v) VALUES ('gone_floor', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", (str(old),))
                conn.commit()
        if _need_checkpoint[0]:
            checkpoint(conn)
    if total:
        on_change()
    return total
