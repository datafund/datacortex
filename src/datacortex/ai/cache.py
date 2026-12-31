"""SQLite cache for document embeddings."""

import hashlib
import sqlite3
from datetime import datetime
from typing import Optional

import numpy as np


def init_embeddings_table(conn: sqlite3.Connection) -> None:
    """Create embeddings table if it doesn't exist.

    Args:
        conn: SQLite connection to space database
    """
    conn.execute("""
        CREATE TABLE IF NOT EXISTS embeddings (
            file_id TEXT PRIMARY KEY,
            embedding BLOB NOT NULL,
            model TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            created_at TEXT NOT NULL
        )
    """)
    conn.commit()


def get_cached_embedding(conn: sqlite3.Connection, file_id: str) -> Optional[np.ndarray]:
    """Retrieve cached embedding for a file.

    Args:
        conn: SQLite connection to space database
        file_id: File identifier

    Returns:
        Embedding vector as numpy array, or None if not cached
    """
    cursor = conn.execute("""
        SELECT embedding FROM embeddings WHERE file_id = ?
    """, (file_id,))

    row = cursor.fetchone()
    if row is None:
        return None

    # Deserialize from BLOB
    embedding_bytes = row[0]
    embedding = np.frombuffer(embedding_bytes, dtype=np.float32)
    return embedding


def save_embedding(
    conn: sqlite3.Connection,
    file_id: str,
    embedding: np.ndarray,
    model: str,
    content_hash: str
) -> None:
    """Save or update embedding in cache.

    Args:
        conn: SQLite connection to space database
        file_id: File identifier
        embedding: Embedding vector
        model: Model name used
        content_hash: MD5 hash of content for change detection
    """
    # Serialize embedding to bytes
    embedding_bytes = embedding.astype(np.float32).tobytes()
    created_at = datetime.now().isoformat()

    conn.execute("""
        INSERT OR REPLACE INTO embeddings (file_id, embedding, model, content_hash, created_at)
        VALUES (?, ?, ?, ?, ?)
    """, (file_id, embedding_bytes, model, content_hash, created_at))

    conn.commit()


def save_embeddings_batch(
    conn: sqlite3.Connection,
    items: list[tuple[str, np.ndarray, str, str]],
) -> int:
    """Save or update a batch of embeddings in a single transaction.

    Args:
        conn: SQLite connection to space database
        items: Sequence of (file_id, embedding, model, content_hash) tuples

    Returns:
        Number of rows written
    """
    if not items:
        return 0

    created_at = datetime.now().isoformat()
    rows = [
        (file_id, embedding.astype(np.float32).tobytes(), model, content_hash, created_at)
        for file_id, embedding, model, content_hash in items
    ]
    conn.executemany("""
        INSERT OR REPLACE INTO embeddings (file_id, embedding, model, content_hash, created_at)
        VALUES (?, ?, ?, ?, ?)
    """, rows)
    conn.commit()
    return len(rows)


def prune_orphan_embeddings(conn: sqlite3.Connection) -> int:
    """Delete embeddings whose file_id no longer exists in the files table."""
    cursor = conn.execute("""
        DELETE FROM embeddings
        WHERE file_id NOT IN (SELECT id FROM files)
    """)
    removed = cursor.rowcount if cursor.rowcount is not None else 0
    if removed:
        conn.commit()
    return removed


def get_stale_embeddings(conn: sqlite3.Connection, files: list[dict]) -> list[str]:
    """Find file_ids that need embedding recomputation.

    Returns IDs where:
    - No cached embedding exists
    - Content hash changed (content was modified)

    Args:
        conn: SQLite connection to space database
        files: List of file dicts with 'id', 'title', 'content'

    Returns:
        List of file_ids needing recomputation
    """
    from .embeddings import compute_content_hash

    cached_hashes = {
        row[0]: row[1]
        for row in conn.execute("SELECT file_id, content_hash FROM embeddings")
    }

    stale_ids = []
    for file in files:
        file_id = file['id']
        title = file.get('title', '')
        content = file.get('content', '')
        current_hash = compute_content_hash(title, content)
        if cached_hashes.get(file_id) != current_hash:
            stale_ids.append(file_id)

    return stale_ids


def load_all_embeddings(conn: sqlite3.Connection) -> dict[str, np.ndarray]:
    """Load all cached embeddings for a space.

    Args:
        conn: SQLite connection to space database

    Returns:
        Dict mapping file_id to embedding vector
    """
    cursor = conn.execute("""
        SELECT file_id, embedding FROM embeddings
    """)

    embeddings = {}
    for row in cursor:
        file_id = row[0]
        embedding_bytes = row[1]
        embedding = np.frombuffer(embedding_bytes, dtype=np.float32)
        embeddings[file_id] = embedding

    return embeddings
