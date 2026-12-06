"""Private DuckDB catalog worker. Invoked with Python's isolated -I mode."""
import json
import pathlib
import shutil
import sys

sys.path.append("/tmp/tc-python")
import duckdb


def project_file(name):
    root = pathlib.Path("/work")
    value = (root / name).resolve()
    if root not in value.parents or not value.is_file():
        raise ValueError("Unknown project database file")
    return value


def sample(value):
    if isinstance(value, bytes):
        return "<%d bytes>" % len(value)
    if value is None or isinstance(value, (int, bool)):
        return str(value) if isinstance(value, int) and abs(value) > 2**53 else value
    if isinstance(value, float) and str(value) not in ("nan", "inf", "-inf"):
        return value
    return str(value)[:512]


def run(request):
    dbfile = "/tmp/tracecode.duckdb"
    if request.get("init") and request.get("database"):
        shutil.copyfile(project_file(request["database"]), dbfile)
    db = duckdb.connect(
        dbfile,
        read_only=not request.get("init", False),
        config={
            "enable_external_access": "false",
            "allow_unsigned_extensions": "false",
            "autoinstall_known_extensions": "false",
            "autoload_known_extensions": "false",
            "threads": "2",
            "memory_limit": "300MB",
            "max_temp_directory_size": "150MB",
        },
    )
    try:
        db.execute("SET lock_configuration=true")
        if request.get("init"):
            total = 0
            for file in request["scripts"]:
                source = project_file(file)
                total += source.stat().st_size
                if total > 16 * 1024 * 1024:
                    raise ValueError("SQL scripts exceed the private database limit")
                try:
                    with open(source, encoding="utf-8-sig") as stream:
                        db.execute(stream.read())
                except Exception as e:
                    raise ValueError(file + " · " + str(e)[:1200]) from e
            cols = db.execute("""SELECT c.table_schema,c.table_name,t.table_type,c.column_name,c.data_type,c.is_nullable='NO'
                FROM information_schema.columns c JOIN information_schema.tables t USING(table_catalog,table_schema,table_name)
                WHERE c.table_catalog=current_database() AND c.table_schema NOT IN ('information_schema','pg_catalog')
                ORDER BY 1,2,c.ordinal_position LIMIT 20001""").fetchall()
            constraints = db.execute("""SELECT schema_name,table_name,constraint_type,constraint_column_names,referenced_table,referenced_column_names
                FROM duckdb_constraints() WHERE database_name=current_database() AND constraint_type IN ('FOREIGN KEY','PRIMARY KEY')
                ORDER BY schema_name,table_name,constraint_index LIMIT 7001""").fetchall()
            if len(cols) > 20000 or len(constraints) > 7000:
                raise ValueError("Schema exceeds the interactive catalog limit")
            return {"version": duckdb.__version__, "columns": cols, "constraints": constraints}
        return {"rows": [[sample(v) for v in row] for row in db.execute(request["sql"]).fetchmany(26)]}
    finally:
        db.close()


try:
    print(json.dumps(run(json.load(sys.stdin)), allow_nan=False))
except Exception as error:
    print(json.dumps({"error":str(error)[:1800]}))
