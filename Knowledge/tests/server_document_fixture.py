def document(page='101',version=1,content='Synthetic checkout requires a shipping address.\n',**changes):
    return dict(instance='synthetic-cloud-id',page_id=page,version=version,title='Synthetic shipping rule',
                url='https://docs.example.invalid/wiki/pages/'+page,content=content,
                retrieved_at='2026-11-25T00:00:00Z',representation='text',**changes)
