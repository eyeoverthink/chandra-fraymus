from django.contrib.auth.decorators import login_required
from django.contrib.auth.mixins import LoginRequiredMixin
from django.http import JsonResponse
from django.shortcuts import get_object_or_404
from django.views.decorators.csrf import csrf_exempt
from django.views.generic import UpdateView
from .models import Invoice, Card


@login_required
def invoice(request, pk):
    inv = Invoice.objects.get(pk=pk)
    return JsonResponse(inv.as_dict())


@login_required
def my_invoice(request, pk):
    inv = get_object_or_404(Invoice, pk=pk, patient__user=request.user)
    return JsonResponse(inv.as_dict())


class InvoiceUpdate(LoginRequiredMixin, UpdateView):
    model = Invoice
    fields = ["memo"]

    def get_queryset(self):
        return Invoice.objects.filter(patient__user=self.request.user)


@csrf_exempt
@login_required
def delete_card(request, pk):
    Card.objects.filter(pk=pk).delete()
    return JsonResponse({"ok": True})
