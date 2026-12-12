import jwt
from fastapi import Depends, HTTPException, Header

SECRET_KEY = "__R30_JWT_KEY__"

def current_user(authorization: str = Header(...)):
    try:
        claims = jwt.decode(authorization.removeprefix("Bearer "), SECRET_KEY, algorithms=["HS256"])
    except jwt.PyJWTError:
        raise HTTPException(status_code=401)
    return claims

def require_staff(user=Depends(current_user)):
    if user.get("role") != "staff":
        raise HTTPException(status_code=403)
    return user

def ensure_owner(record, user):
    if record is None or record.owner_id != user["sub"]:
        raise HTTPException(status_code=404)
    return record

def user_can_see(user, record):
    return record is not None and record.owner_id == user["sub"]
