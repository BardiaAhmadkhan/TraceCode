import asyncio
import sqlite3
import flet as ft


def reserve_parcel():
    with sqlite3.connect(":memory:") as db:
        return db.execute("SELECT 42").fetchone()[0]


def main(page: ft.Page):
    page.title = "Dispatch board"
    result = ft.Text("Ready")

    def reserve(event):
        result.value = "Reserved " + str(reserve_parcel())
        page.update()

    async def release(event):
        await asyncio.sleep(0.02)
        result.value = "Released"
        page.update()

    page.add(ft.ElevatedButton("Reserve parcel", on_click=reserve),
             ft.ElevatedButton("Release parcel", on_click=release), result)
    page.add(ft.ElevatedButton("Repeat", on_click=reserve),
             ft.ElevatedButton("Repeat", on_click=release))


if __name__ == "__main__":
    ft.app(target=main)
