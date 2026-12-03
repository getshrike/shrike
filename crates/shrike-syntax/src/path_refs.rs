//! Shared AST helpers for reading static member paths and symbol identities.
//!
//! The flags and security analyzers need the same facts from an expression: a
//! dotted path made only of literal segments, a literal string, and a stable
//! key for a binding or reference. Keeping them here means a parser change has
//! one place to land instead of two analyzers drifting apart.

use oxc_ast::ast::{
    BindingIdentifier, ChainElement, Expression, IdentifierReference, MemberExpression,
};
use oxc_semantic::{Scoping, SymbolId};

/// Symbol identity when semantic analysis resolved it, otherwise the name.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum VarKey {
    Symbol(SymbolId),
    Name(String),
}

/// Static dotted path through member, chain, and TypeScript wrapper expressions.
pub fn path_segments(expression: &Expression<'_>) -> Option<Vec<String>> {
    match expression {
        Expression::Identifier(identifier) => Some(vec![identifier.name.to_string()]),
        Expression::MetaProperty(meta) => Some(vec![
            meta.meta.name.to_string(),
            meta.property.name.to_string(),
        ]),
        Expression::ChainExpression(chain) => chain_path(&chain.expression),
        Expression::ParenthesizedExpression(paren) => path_segments(&paren.expression),
        Expression::TSAsExpression(cast) => path_segments(&cast.expression),
        Expression::TSSatisfiesExpression(cast) => path_segments(&cast.expression),
        Expression::TSTypeAssertion(cast) => path_segments(&cast.expression),
        Expression::TSNonNullExpression(cast) => path_segments(&cast.expression),
        Expression::TSInstantiationExpression(instantiation) => {
            path_segments(&instantiation.expression)
        }
        _ => member_path(expression.as_member_expression()?),
    }
}

fn chain_path(element: &ChainElement<'_>) -> Option<Vec<String>> {
    match element {
        ChainElement::CallExpression(call) => path_segments(&call.callee),
        ChainElement::TSNonNullExpression(expression) => path_segments(&expression.expression),
        _ => member_path(element.member_expression()?),
    }
}

pub fn member_path(member: &MemberExpression<'_>) -> Option<Vec<String>> {
    match member {
        MemberExpression::StaticMemberExpression(member) => {
            let mut path = path_segments(&member.object)?;
            path.push(member.property.name.to_string());
            Some(path)
        }
        MemberExpression::ComputedMemberExpression(member) => {
            let mut path = path_segments(&member.object)?;
            if let Some(key) = static_string(&member.expression) {
                path.push(key);
            }
            Some(path)
        }
        MemberExpression::PrivateFieldExpression(member) => {
            let mut path = path_segments(&member.object)?;
            path.push(format!("#{}", member.field.name));
            Some(path)
        }
    }
}

/// Literal string value, including a template literal with no interpolations.
pub fn static_string(expression: &Expression<'_>) -> Option<String> {
    match expression {
        Expression::StringLiteral(literal) => Some(literal.value.to_string()),
        Expression::TemplateLiteral(template) if template.expressions.is_empty() => template
            .quasis
            .first()
            .map(|quasi| quasi.value.raw.to_string()),
        Expression::ParenthesizedExpression(paren) => static_string(&paren.expression),
        _ => None,
    }
}

/// Stable key for a binding, using the resolved symbol when one exists.
pub fn binding_key(identifier: &BindingIdentifier<'_>) -> VarKey {
    identifier
        .symbol_id
        .get()
        .map_or_else(|| VarKey::Name(identifier.name.to_string()), VarKey::Symbol)
}

/// Stable key for a reference, using the resolved symbol when one exists.
pub fn reference_key(reference: &IdentifierReference<'_>, scoping: &Scoping) -> VarKey {
    let symbol = reference
        .reference_id
        .get()
        .and_then(|id| scoping.get_reference(id).symbol_id());
    symbol.map_or_else(|| VarKey::Name(reference.name.to_string()), VarKey::Symbol)
}
