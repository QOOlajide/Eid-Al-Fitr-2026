
Phase 1: Indexing (Offline / Ingestion)

1. Load & Extract Data: Pull source documents (PDFs, web pages, transcripts, docs) and extract clean text.
2. Split into Chunks: Break long text into smaller, overlapping chunks so retrieval stays focused and fits within context limits.
3. Generate Embeddings: Pass each chunk through an embedding model (such as a sentence transformer or FastEmbed model) to convert text into dense or sparse vectors.
4. Upsert to Qdrant: Store each vector in a Qdrant collection as a point alongside its payload (the original chunk text and metadata like source URL, page number, or timestamps).

Phase 2: Retrieval & Generation (Runtime)

5. Embed the User Query: Convert the incoming question into a vector using the same embedding model used for the chunks.
6. Search Qdrant: Query the collection (using APIs like query_points) to find the top-K closest vectors based on similarity metrics (like cosine distance), optionally applying payload filters.
7. Augment the Prompt: Inject the retrieved text chunks into a prompt template with clear instructions telling the LLM to ground its answer in that context.
8. Generate the Response: Send the augmented prompt to an LLM (with or without streaming) to produce the final answer.