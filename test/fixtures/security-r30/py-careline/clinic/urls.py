from django.urls import path
from . import views
urlpatterns = [
    path("invoices/<int:pk>/", views.invoice),
    path("me/invoices/<int:pk>/", views.my_invoice),
    path("me/invoices/<int:pk>/edit/", views.InvoiceUpdate.as_view()),
    path("cards/<int:pk>/delete/", views.delete_card),
]
