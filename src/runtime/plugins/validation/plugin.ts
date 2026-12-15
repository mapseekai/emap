import type { Component } from 'cordis';
import type { Validator } from '../../../engine/map/validation/validator';
import {
  topologyValidator,
  type TopologyValidatorOptions,
} from '../../../engine/map/validation/builtin/topology';
/** Validators are opt-in so a viewer never pays for topology validation on every commit. */
export function validatorPlugin(validator: Validator, id = validator.name): Component.Object {
  return {
    name: `feature.validation.${id}`,
    inject: ['validation'],
    apply(ctx) {
      ctx.effect(function* () {
        yield ctx.effect(() => ctx.validation.validators.register(validator));
      });
    },
  };
}
export function topologyValidationPlugin(options: TopologyValidatorOptions = {}): Component.Object {
  return validatorPlugin(topologyValidator(options));
}
