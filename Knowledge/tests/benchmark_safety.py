"""Fail closed before writing to any benchmark database."""


def require_checks():
    if not __debug__:
        raise RuntimeError('benchmarks require Python without -O')


def require_empty_database(db):
    require_checks()
    with db.transaction() as c:
        name,can_inspect=c.execute("SELECT DB_NAME(),HAS_PERMS_BY_NAME(DB_NAME(),'DATABASE','VIEW DEFINITION')").fetchone()
        if not name or name.casefold() in ('master','model','msdb','tempdb') or can_inspect!=1:
            raise RuntimeError('benchmark requires visible disposable user database')
        if c.execute("SELECT COUNT_BIG(*) FROM sys.objects WHERE is_ms_shipped=0").fetchone()[0]:
            raise RuntimeError('benchmark requires a fresh disposable database')
        if c.execute("SELECT COUNT_BIG(*) FROM sys.schemas WHERE name='kn'").fetchone()[0]:
            raise RuntimeError('benchmark requires a fresh disposable database')
