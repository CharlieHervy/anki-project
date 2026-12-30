import os
import uuid
from sqlalchemy import create_engine, Column, String, Boolean, Integer, DateTime, ForeignKey, text
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import declarative_base, sessionmaker, relationship
from sqlalchemy.sql import func
from dotenv import load_dotenv

load_dotenv()

database_url = os.environ.get("DATABASE_URL", "").replace("postgresql://", "postgresql+psycopg2://")
engine = create_engine(database_url, pool_pre_ping=True)

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()


class SessionModel(Base):
    __tablename__ = "sessions"

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    user_id = Column(String, nullable=False)
    title = Column(String, nullable=True)           # ← extraheras från TITLE:-raden
    source_material = Column(String, nullable=True) # ← sparas vid generering
    # Outputen från preprocess_source_material() i generator.py — samma
    # innehåll som source_material om preprocessing-steget fallerade (fail-
    # open). Framtidssäkring för en eventuell visningsfunktion; inte
    # exponerad i UI idag. Se backend/sql/preprocessed_source_material.sql.
    preprocessed_source_material = Column(String, nullable=True)
    # Bakgrundspipelinens status för /api/generate — satt till 'processing' när
    # sessionen skapas, uppdaterad till 'reviewing'/'done'/'error' av
    # run_generation_pipeline() i main.py. NULL på sessioner skapade innan
    # detta fält fanns; inget läser status för dem (historiken pollar inte).
    # Pollas av GET /api/generate/{session_id}/status — se den kommentaren för
    # varför generering inte längre hänger på en enda öppen anslutning.
    status = Column(String, nullable=True)
    error_message = Column(String, nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now())
    cards = relationship("CardModel", back_populates="session", cascade="all, delete")


class CardModel(Base):
    __tablename__ = "cards"

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    session_id = Column(UUID(as_uuid=True), ForeignKey("sessions.id"), nullable=False)
    user_id = Column(String, nullable=False)
    position = Column(Integer, nullable=False)
    text = Column(String, nullable=False)
    extra = Column(String)
    tags = Column(String)
    deck = Column(String)
    logg = Column(String)
    approved = Column(Boolean, default=True)
    card_type = Column(String, default='cloze')
    # Exempelmening, bara på glosortkort. Nullbar: cloze- och qa-kort har
    # ingen. Se sql/vocab_example.sql.
    example = Column(String)
    # Exportspårning, se sql/card_export_tracking.sql. exported_at är när
    # kortet senast exporterades (null = aldrig). exported_hash är kortets
    # fingeravtryck vid den exporten; skiljer det sig från dagens är kortet
    # "ändrat efter export".
    exported_at = Column(DateTime(timezone=True))
    exported_hash = Column(String)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    session = relationship("SessionModel", back_populates="cards")
    images = relationship(
        "CardImageModel",
        back_populates="card",
        cascade="all, delete-orphan",
        order_by="CardImageModel.position",
    )


class CardImageModel(Base):
    """
    Användartillagda bilder på ett kort. Egen tabell, inte en kolumn på cards,
    eftersom flera bilder per kort stöds och ordningen mellan dem är data.

    storage_path pekar in i den privata bucketen 'card-images'; se
    card_image_storage.py för sökvägskonventionen.
    """
    __tablename__ = "card_images"

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    card_id = Column(UUID(as_uuid=True), ForeignKey("cards.id", ondelete="CASCADE"), nullable=False)
    storage_path = Column(String, nullable=False)
    position = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    card = relationship("CardModel", back_populates="images")


class DemoCard(Base):
    __tablename__ = "demo_cards"

    id               = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    subject          = Column(String, nullable=False)
    text             = Column(String, nullable=False)
    extra            = Column(String, nullable=False)
    highlight_phrase = Column(String, nullable=False)
    position         = Column(Integer, nullable=False)


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()