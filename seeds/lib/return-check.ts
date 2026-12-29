import { PreparationStepInput } from '../../helpers/api-entities';
import { execSql } from '../../helpers/db-helper';
import {
  apiGetRentalPreparation,
  apiTransitionRental,
  completePreparationCheck,
  inspectRentalBatch,
  preparationChecks,
} from '../../helpers/rental-preparation';
import { assertOk, readJson } from '../../helpers/response';
import { Lot } from './lot';

/**
 * Conferência da volta (PLANO-CONFERENCIA-AO-GUARDAR): o que as massas dos fluxos
 * 13.17 (Portal), 15.4, FC-43, FC-44 e FC-45 (escritório) dividem. Mora aqui porque o
 * `full-flows.ts` importa o `13-portal.ts`: importar de volta fecharia um ciclo.
 */

/** Um passo "Ao guardar, na volta" (Etapas 387 e 388). */
export interface ReturnStep {
  title: string;
  category: PreparationStepInput['category'];
  isMandatory: boolean;
  requiresPhoto: boolean;
  failAction: 'OpenDamage' | 'RequireCleaning' | 'NoteOnly';
}

/**
 * POST /api/equipment-types com passos "Ao guardar" e requisito contado na volta,
 * que o `apiCreateEquipmentType` (só as etapas da saída e da montagem) não leva.
 */
export async function createReturnCheckType(
  lot: Lot,
  input: { name: string; code: string; category: 'Furniture' | 'Inflatable'; steps: ReturnStep[]; stakes?: number },
): Promise<string> {
  const res = await lot.api.post('/api/equipment-types', {
    data: {
      name: input.name,
      code: `${input.code}${lot.id}`.toUpperCase().slice(0, 20),
      category: input.category,
      requiresPower: false,
      setupTimeMinutes: 30,
      teardownTimeMinutes: 20,
      minMonitors: 0,
      pricing: {
        basePriceDaily: 50,
        basePriceHourly: 10,
        extraHourPrice: 10,
        setupFee: 0,
        deliveryFeePerKm: 0,
        depositAmount: 0,
        lateReturnFeePerHour: 10,
        damageFeeMinimum: 50,
      },
      setupRequirements: input.stakes
        ? [{ name: 'Estaca', category: 'Accessory', isMandatory: true, notes: null, quantity: input.stakes, countOnReturn: true }]
        : [],
      description: 'Tipo com conferência da volta',
      preparationSteps: input.steps.map((s) => ({ ...s, instructions: null, stage: 'OnReturn' })),
    },
  });
  await assertOk(res, 'POST /api/equipment-types');
  return (await readJson<{ id: string }>(res)).id;
}

/** Leva a locação do rascunho a "Em uso", com a preparação e a inspeção de saída feitas. */
export async function takeRentalToUse(lot: Lot, rentalId: string): Promise<void> {
  await apiTransitionRental(lot.api, rentalId, 'Reserved', 'Confirmed', 'Preparing');
  for (const check of preparationChecks(await apiGetRentalPreparation(lot.api, rentalId))) {
    await assertOk(await completePreparationCheck(lot.api, rentalId, check.id), 'item da preparação');
  }
  await assertOk(await inspectRentalBatch(lot.api, rentalId, { type: 'Outbound' }), 'inspeção de saída');
  await apiTransitionRental(lot.api, rentalId, 'Dispatched', 'Delivered', 'InUse');
}

/** O problema de uma unidade na volta (15.4); `itemTitle` é o passo que falhou ou a peça que faltou. */
export interface ReturnProblem {
  unitId: string;
  outcome: 'MinorWear' | 'MissingParts' | 'Lost';
  itemTitle?: string;
  missingQuantity?: number;
  notes?: string;
}

interface ReturnCheck {
  groups: Array<{
    presentUnitCount: number;
    items: Array<{ id: string; source: 'Step' | 'Requirement'; title: string; expectedCount: number | null }>;
    units: Array<{ rentalItemId: string; equipmentUnitId: string }>;
  }>;
}

/**
 * Da locação "Em uso" à "Concluída", com a conferência da volta feita: os problemas
 * dados, o resto conferido. A conclusão recua `daysAgo` dias por SQL, porque a API
 * grava o instante de agora e é por ele que a janela de 60 dias do "Revisar unidade" conta.
 */
export async function completeRentalReturn(
  lot: Lot,
  rentalId: string,
  problems: ReturnProblem[],
  daysAgo: number,
): Promise<void> {
  const url = `/api/rentals/${rentalId}/return-check`;
  await apiTransitionRental(lot.api, rentalId, 'Returned');
  const read = async (): Promise<ReturnCheck['groups']> => {
    const res = await lot.api.get(url);
    await assertOk(res, 'GET return-check');
    return (await readJson<ReturnCheck>(res)).groups;
  };

  const opened = await read();
  for (const problem of problems) {
    const group = opened.find((g) => g.units.some((u) => u.equipmentUnitId === problem.unitId))!;
    const unit = group.units.find((u) => u.equipmentUnitId === problem.unitId)!;
    await assertOk(
      await lot.api.put(`${url}/units/${unit.rentalItemId}/outcome`, {
        data: {
          outcome: problem.outcome,
          itemId: group.items.find((i) => i.title === problem.itemTitle)?.id ?? null,
          missingQuantity: problem.missingQuantity ?? null,
          notes: problem.notes ?? null,
        },
      }),
      'problema na volta',
    );
  }

  // Relê: a extraviada muda as unidades presentes e as peças esperadas.
  for (const group of await read()) {
    for (const item of group.items) {
      const missing = problems
        .filter((p) => p.outcome === 'MissingParts' && p.itemTitle === item.title)
        .reduce((sum, p) => sum + (p.missingQuantity ?? 0), 0);
      const isStep = item.source === 'Step';
      await assertOk(
        await lot.api.post(`${url}/items/${item.id}/complete`, {
          data: {
            status: 'Done',
            confirmedUnits: isStep ? group.presentUnitCount : null,
            countedQuantity: isStep ? null : (item.expectedCount ?? 0) - missing,
            notes: null,
          },
        }),
        'item da conferência da volta',
      );
    }
  }
  await assertOk(await lot.api.post(`${url}/complete`), 'conclusão da conferência da volta');
  await apiTransitionRental(lot.api, rentalId, 'Completed');
  execSql(
    `UPDATE "RentalReturnChecks" SET "CompletedAt" = "CompletedAt" - interval '${Math.trunc(daysAgo)} days' WHERE "RentalId" = '${rentalId.replace(/'/g, "''")}';`,
  );
}

/** Reutilizável com passos "Ao guardar", que o `apiCreateProduct` (só os da saída) não leva. */
export async function createReturnCheckProduct(
  lot: Lot,
  input: { name: string; unit: string; unitCost: number; steps: ReturnStep[]; stock?: number },
): Promise<string> {
  const res = await lot.api.post('/api/products', {
    data: {
      name: input.name,
      category: 'Materiais',
      unit: input.unit,
      unitCost: input.unitCost,
      wastePercent: 0,
      isReusable: true,
      lifeExpectancyEvents: 20,
      activityProducts: [],
      preparationSteps: input.steps.map(({ title, category, isMandatory, failAction }) => ({
        title,
        category,
        isMandatory,
        failAction,
        instructions: null,
        stage: 'OnReturn',
      })),
    },
  });
  await assertOk(res, 'POST /api/products');
  const id = (await readJson<{ id: string }>(res)).id;
  if (input.stock) {
    await assertOk(
      await lot.api.post('/api/stock/movements', {
        data: {
          productId: id,
          type: 'Purchase',
          quantity: input.stock,
          unitCost: input.unitCost,
          supplierName: 'Fornecedor da massa',
        },
      }),
      'POST /api/stock/movements',
    );
  }
  return id;
}
